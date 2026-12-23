import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ColumnBatch,
  FilterOperator,
  HashAggregateOperator,
  VectorOperator,
} from '../src/query/executor.mjs';
import { RESPParser, RESPProtocolError, encodeCommand, encodeRESP } from '../src/server/resp-codec.mjs';
import { BloomFilter } from '../src/storage/bloom.mjs';
import { crc32c, crc32cByte } from '../src/storage/crc32.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { SkipList } from '../src/storage/skiplist.mjs';
import {
  DELETE,
  PUT,
  BlockCache,
  SSTableBuilder,
  SSTableReader,
  compareInternalKeys,
  compareInternalUserKey,
  compareKeys,
  decodeInternalKey,
  encodeInternalKey,
  internalKeyUserKey,
  readInternalKeyTag,
} from '../src/storage/sstable.mjs';
import {
  BLOCK_SIZE,
  WALReader,
  WALWriter,
  decodeRecord,
  encodeBatch,
  encodeDelete,
  encodePut,
} from '../src/storage/wal.mjs';
import {
  BitReader,
  BitWriter,
  FloatCodec,
  TimestampCodec,
  Varint,
} from '../src/tsdb/compression.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-optimization-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('CRC32C single-byte scratch hashing matches ordinary hashing for every byte and seed', () => {
  for (const seed of [0, 1, 0xdeadbeef, 0xffffffff]) {
    for (let byte = 0; byte < 256; byte += 1) {
      assert.equal(crc32cByte(byte, seed), crc32c(Uint8Array.of(byte), seed));
    }
  }
  for (const invalid of [-1, 256, 1.5, Number.NaN, '1']) {
    assert.throws(() => crc32cByte(invalid), RangeError);
  }
  assert.throws(() => crc32cByte(1, -1), RangeError);
});

test('WAL numeric varints preserve safe-integer boundaries and reject overflow', () => {
  const sequences = [
    0, 1, 127, 128, 129, 16_383, 16_384, 2 ** 21 - 1, 2 ** 21,
    0xffffffff, 0x100000000, 2 ** 48, Number.MAX_SAFE_INTEGER,
  ];
  for (const seq of sequences) {
    const key = Buffer.alloc(seq % 257, seq & 0xff);
    const value = Buffer.alloc((seq + 128) % 513, 0xa5);
    assert.deepEqual(decodeRecord(encodePut(seq, key, value)), {
      type: 'put', seq, key, value,
    });
  }
  assert.throws(
    () => decodeRecord(Buffer.from([1, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x1f])),
    /safe-integer/i,
  );
  assert.throws(
    () => decodeRecord(Buffer.from([1, ...new Array(9).fill(0x80), 1])),
    /safe-integer/i,
  );
});

test('WAL writer reuses frame storage across queued and fragmented writes', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'reused-frames.wal');
  const writer = new WALWriter(path);
  await writer.open();
  const payloads = [Buffer.from('first'), Buffer.alloc(BLOCK_SIZE + 17, 2), Buffer.from('last')];
  await writer.append(payloads[0]);
  const frame = writer._frame;
  assert.ok(frame !== null);
  await writer.append(payloads[1]);
  assert.equal(writer._frame, frame);
  await writer.append(payloads[2]);
  await Promise.all(Array.from({ length: 20 }, (_, index) => {
    const payload = Buffer.from(`queued:${index}`);
    payloads.push(payload);
    return writer.append(payload);
  }));
  assert.equal(writer._frame, frame);
  await writer.close();

  const recovered = await new WALReader(path).readAll({ strict: true });
  assert.equal(recovered.length, payloads.length);
  for (let index = 0; index < payloads.length; index += 1) {
    assert.deepEqual(recovered[index], payloads[index]);
  }
});

test('SSTable exact-size prefix blocks roundtrip varint and restart boundaries', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'prefix-boundaries.sst');
  const entries = Array.from({ length: 300 }, (_, index) => [
    Buffer.from(`shared/prefix/that/is/intentionally/long/${String(index).padStart(5, '0')}`),
    Buffer.alloc([0, 1, 127, 128, 129, 255][index % 6], index & 0xff),
  ]);
  entries.push([Buffer.from('shared/prefix/that/is/intentionally/long/zzzzz'), Buffer.alloc(16_384, 7)]);
  const builder = new SSTableBuilder(path, {
    blockSize: 128,
    restartInterval: 3,
    compression: 'none',
  });
  for (const [key, value] of entries) builder.add(key, value);
  await builder.finish();

  const reader = await SSTableReader.open(path);
  t.after(() => reader.close());
  assert.equal(await reader.verifyChecksum(), true);
  for (const [key, value] of entries) assert.deepEqual(await reader.get(key), value);
  let index = 0;
  for await (const [key, value] of reader) {
    assert.deepEqual(key, entries[index][0]);
    assert.deepEqual(value, entries[index][1]);
    index += 1;
  }
  assert.equal(index, entries.length);
});

test('SkipList reuses search scratch and preserves correctness for reentrant comparators', () => {
  let list;
  let nested = false;
  const comparator = (left, right) => {
    if (!nested && left === 1 && right === 2) {
      nested = true;
      list.set(99, 'nested');
      nested = false;
    }
    return left - right;
  };
  list = new SkipList({ comparator, random: () => 0.99 });
  const scratch = list._update;
  list.set(1, 'one');
  list.set(2, 'two');
  assert.equal(list._update, scratch);
  assert.equal(list._updateInUse, false);
  assert.deepEqual([...list], [[1, 'one'], [2, 'two'], [99, 'nested']]);
  assert.deepEqual([...list.range(2, 100)], [[2, 'two'], [99, 'nested']]);
  assert.equal(list.delete(2), true);
  assert.equal(list._update, scratch);
  assert.equal(list._updateInUse, false);

  let fail = true;
  const failing = new SkipList({
    comparator: (left, right) => {
      if (fail) throw new Error('comparator failure');
      return left - right;
    },
  });
  failing.set(1, 'one');
  assert.throws(() => failing.set(2, 'two'), /comparator failure/);
  assert.equal(failing._updateInUse, false);
  fail = false;
  failing.set(2, 'two');
  assert.deepEqual([...failing.keys()], [1, 2]);
});

test('BlockCache hits retain entry nodes and linked LRU invariants', () => {
  const cache = new BlockCache(40);
  const values = new Map();
  for (const key of ['a', 'b', 'c', 'd']) {
    const value = Buffer.alloc(10, key.charCodeAt(0));
    values.set(key, value);
    cache.set(key, value);
  }
  const node = cache._entries.get('a');
  for (let index = 0; index < 1000; index += 1) assert.equal(cache.get('a'), values.get('a'));
  assert.equal(cache._entries.get('a'), node);
  assert.equal(cache._newest, node);
  assert.equal(node.next, null);

  cache.get('b');
  cache.set('e', values.get('a'));
  assert.equal(cache.has('c'), false);
  assert.equal(cache._oldest.key, 'd');
  assert.equal(cache._oldest.previous, null);
  assert.equal(cache._newest.key, 'e');
  assert.equal(cache.delete('d'), true);
  assert.equal(cache.delete('d'), false);
  cache.clear();
  assert.equal(cache._oldest, null);
  assert.equal(cache._newest, null);
  assert.equal(cache.byteSize, 0);
});

test('BloomFilter reuses typed hash storage, including after deserialization', () => {
  const filter = new BloomFilter(1000);
  const scratch = filter._hashValues;
  for (let index = 0; index < 1000; index += 1) filter.add(`key:${index}`);
  for (let index = 0; index < 1000; index += 1) {
    assert.equal(filter.mightContain(`key:${index}`), true);
    assert.equal(filter._hashValues, scratch);
  }
  const restored = BloomFilter.deserialize(filter.serialize());
  assert.ok(restored._hashValues instanceof Uint32Array);
  assert.equal(restored.mightContain('key:999'), true);
  assert.equal(restored.mightContain('key:999'), true);
});

test('numeric bit packing matches an independent binary reference at every width', () => {
  const writer = new BitWriter(0);
  const cases = [];
  let expectedBits = '';
  for (let width = 0; width <= 53; width += 1) {
    const maximum = width === 0 ? 0 : Math.min(Number.MAX_SAFE_INTEGER, 2 ** width - 1);
    for (const value of [...new Set([0, Math.min(1, maximum), maximum])]) {
      writer.writeBits(value, width);
      cases.push({ value, width });
      expectedBits += width === 0 ? '' : value.toString(2).padStart(width, '0');
    }
  }
  expectedBits = expectedBits.padEnd(Math.ceil(expectedBits.length / 8) * 8, '0');
  const expected = Uint8Array.from(
    expectedBits.match(/.{8}/gu) ?? [],
    (byte) => Number.parseInt(byte, 2),
  );
  assert.deepEqual(writer.toBuffer(), expected);
  assert.ok(writer._bytes.length >= writer.byteLength);
  assert.ok(writer._bytes.length <= Math.max(64, writer.byteLength * 2));

  const reader = new BitReader(expected, writer.bitLength);
  for (const { value, width } of cases) assert.equal(reader.readBits(width), value);
  assert.equal(reader.eof, true);
  assert.throws(() => writer.writeBits(1, 0), RangeError);

  const wide = new BitWriter(1);
  wide.writeBigIntBits(0xfedcba9876543210n, 64).writeBigIntBits(-1n, 64);
  const wideReader = new BitReader(wide.toBuffer());
  assert.equal(wideReader.readBigIntBits(64), 0xfedcba9876543210n);
  assert.equal(wideReader.readBigIntBits(64), 0xffffffffffffffffn);
});

test('public numeric varints use canonical encodings at all safe-integer widths', () => {
  const values = new Set([0, 1, Number.MAX_SAFE_INTEGER]);
  for (let bits = 7; bits <= 53; bits += 7) {
    const boundary = Math.min(Number.MAX_SAFE_INTEGER, 2 ** bits);
    values.add(boundary - 1);
    values.add(boundary);
    values.add(boundary + 1);
  }
  for (const value of values) {
    const encoded = Varint.encode(value);
    assert.equal(Varint.decode(encoded), value);
    assert.equal(Varint.decodeBigInt(encoded), BigInt(value));
    let remaining = BigInt(value);
    let expectedLength = 0;
    do {
      expectedLength += 1;
      remaining >>= 7n;
    } while (remaining !== 0n);
    assert.equal(encoded.length, expectedLength);
    const trailing = Buffer.concat([Buffer.from(encoded), Buffer.from([0])]);
    assert.deepEqual(Varint.read(trailing), { value, offset: encoded.length, bytesRead: encoded.length });
    assert.throws(() => Varint.decode(trailing), /trailing/);
  }
});

test('vector filters reuse scratch without mutating prior selections', async () => {
  const batches = [
    new ColumnBatch(Array.from({ length: 16 }, (_, index) => ({ c0: index }))),
    new ColumnBatch(Array.from({ length: 16 }, (_, index) => ({ c0: index + 16 }))),
  ];
  const input = new VectorOperator();
  input.schema = [{ name: 'id', key: 'c0' }];
  input.next = async () => batches.shift() ?? null;
  const filter = new FilterOperator(input, (row) => row.c0 % 2 === 0);
  await filter.open();

  const first = await filter.next();
  const firstSelection = first.selection.slice();
  const firstColumns = first.columns;
  const scratch = filter._selection;
  const second = await filter.next();
  assert.equal(filter._selection, scratch);
  assert.deepEqual(first.selection, firstSelection);
  assert.equal(first.columns, firstColumns);
  assert.deepEqual(first.toRows().map((row) => row.c0), [0, 2, 4, 6, 8, 10, 12, 14]);
  assert.deepEqual(second.toRows().map((row) => row.c0), [16, 18, 20, 22, 24, 26, 28, 30]);
  assert.equal(await filter.next(), null);
  await filter.close();

  const source = new ColumnBatch([{ c0: 1 }, { c0: 2 }]);
  assert.throws(() => source.select([0], 2), RangeError);
  assert.throws(() => source.select([0], -1), RangeError);
  assert.throws(() => source.select([2], 1), RangeError);
});

test('primitive aggregate keys preserve type, null, signed-zero, NaN, and object semantics', async () => {
  const groups = [0, -0, 1n, '1', Number.NaN, Number.NaN, null, undefined,
    { a: 1, b: 2 }, { b: 2, a: 1 }];
  const relation = {
    columns: [{ name: 'group', key: 'c0' }, { name: 'value', key: 'c1' }],
    rows: groups.map((group) => ({ c0: group, c1: 1 })),
  };
  const result = await new HashAggregateOperator(relation, {
    groupBy: [(row) => row.c0],
    aggregates: [{ name: 'sum', args: [(row) => row.c1] }],
  }).collect();
  assert.equal(result.rows.length, 6);
  for (const row of result.rows) {
    assert.equal(row.c1, typeof row.c0 === 'bigint' || row.c0 === '1' ? 1 : 2);
  }
  assert.ok(result.rows.some((row) => row.c0 === 0));
  assert.ok(result.rows.some((row) => row.c0 === 1n));
  assert.ok(result.rows.some((row) => row.c0 === '1'));
  assert.ok(result.rows.some((row) => Number.isNaN(row.c0)));
  assert.ok(result.rows.some((row) => row.c0 === null));
  assert.ok(result.rows.some((row) => typeof row.c0 === 'object' && row.c0 !== null));

  const empty = await new HashAggregateOperator({ columns: [], rows: [] }, {
    aggregates: [{ name: 'count', star: true }],
  }).collect();
  assert.deepEqual(empty.rows, [{ c0: 0 }]);
});

test('RESP ring storage survives fragmentation, capacity reuse, and stale buffered bytes', () => {
  const frames = Buffer.concat([
    encodeCommand(['SET', Buffer.from([0, 255]), Buffer.from([0, 13, 10, 255])]),
    encodeRESP(new Map([[Buffer.from('key'), [1, null, Buffer.from('nested')]]]), 3),
    Buffer.from('PING one two\r\n'),
    encodeCommand(['GET', 'last']),
  ]);
  const originalFrames = frames.slice();
  const expected = new RESPParser().push(frames);
  assert.equal(expected.length, 4);
  for (const chunkSize of [1, 2, 3, 7, 31, 64, 97, 256, frames.length]) {
    const parser = new RESPParser();
    const actual = [];
    for (let offset = 0; offset < frames.length; offset += chunkSize) {
      actual.push(...parser.push(frames.subarray(offset, offset + chunkSize)));
    }
    assert.deepEqual(actual, expected, `chunk size ${chunkSize}`);
    assert.equal(parser.bufferedBytes, 0);
  }

  assert.deepEqual(frames, originalFrames);
  const parser = new RESPParser();
  const command = encodeCommand(['PING']);
  assert.deepEqual(parser.push(command), [[Buffer.from('PING')]]);
  const zeroCopy = parser._buffer;
  assert.deepEqual(parser.push(command), [[Buffer.from('PING')]]);
  assert.equal(parser._buffer.buffer, zeroCopy.buffer);
  assert.deepEqual(parser.push(Buffer.from('$50\r\nabc')), []);
  assert.deepEqual(parser.push(Buffer.from(`${'d'.repeat(47)}\r\n`)), [
    Buffer.concat([Buffer.from('abc'), Buffer.alloc(47, 100)]),
  ]);
  const reusable = parser._buffer;
  assert.deepEqual(parser.push(command), [[Buffer.from('PING')]]);
  assert.equal(parser._buffer, reusable);

  const mutable = Buffer.from(encodeCommand(['SET', 'caller-owned', 'x'.repeat(256)]));
  const prefix = mutable.subarray(0, 40);
  assert.deepEqual(parser.push(prefix), []);
  prefix.fill(0);
  assert.deepEqual(parser.push(mutable.subarray(40)), [
    [Buffer.from('SET'), Buffer.from('caller-owned'), Buffer.alloc(256, 'x')],
  ]);

  const view = new Uint8Array(command.buffer, command.byteOffset, command.byteLength);
  assert.deepEqual(parser.push(view), [[Buffer.from('PING')]]);
  assert.throws(
    () => new RESPParser({ maxBufferLength: 2, maxLineLength: 0 }).push(command),
    RESPProtocolError,
  );
});


test('internal key numeric codec and allocation-free comparator match a BigInt reference', () => {
  const referenceEncode = (userKey, seq, type) => {
    const prefix = Buffer.from(userKey);
    const output = Buffer.alloc(prefix.length + 8);
    prefix.copy(output);
    output.writeBigUInt64LE((BigInt(seq) << 8n) | BigInt(type), prefix.length);
    return output;
  };
  const referenceCompare = (left, right) => {
    const leftUser = left.subarray(0, -8);
    const rightUser = right.subarray(0, -8);
    const userOrder = Buffer.compare(leftUser, rightUser);
    if (userOrder !== 0) return userOrder;
    const leftTag = left.readBigUInt64LE(left.length - 8);
    const rightTag = right.readBigUInt64LE(right.length - 8);
    return leftTag === rightTag ? 0 : leftTag > rightTag ? -1 : 1;
  };

  const userKeys = [
    Buffer.alloc(0),
    Buffer.from([0]),
    Buffer.from([0, 255]),
    Buffer.from([0, 255, 0]),
    Buffer.from('a'),
    Buffer.from('aa'),
    Buffer.from('ab'),
    Buffer.from('b'),
    Buffer.from('user000000000042'),
  ];
  const sequences = [
    0, 1, 2, 255, 256, 257, 0xffffff, 0x1000000, 0x1000001,
    0xffffffff, 0x100000000, 2 ** 48, 2 ** 52, Number.MAX_SAFE_INTEGER,
  ];
  const internalKeys = [];
  for (const userKey of userKeys) {
    for (const seq of sequences) {
      for (const type of [PUT, DELETE]) {
        const encoded = encodeInternalKey(userKey, seq, type);
        assert.deepEqual(encoded, referenceEncode(userKey, seq, type));
        const decoded = decodeInternalKey(encoded);
        assert.deepEqual(decoded, { userKey, seq, type });
        assert.deepEqual(readInternalKeyTag(encoded), { seq, type });
        assert.deepEqual(internalKeyUserKey(encoded), userKey);
        for (const plain of userKeys) {
          assert.equal(Math.sign(compareInternalUserKey(encoded, plain)), Math.sign(Buffer.compare(userKey, plain)));
          assert.equal(Math.sign(compareKeys(userKey, plain)), Math.sign(Buffer.compare(userKey, plain)));
        }
        internalKeys.push(encoded);
      }
    }
  }
  for (let index = 0; index < internalKeys.length; index += 1) {
    const left = internalKeys[index];
    for (let other = Math.max(0, index - 7); other < Math.min(internalKeys.length, index + 7); other += 1) {
      const right = internalKeys[other];
      assert.equal(
        Math.sign(compareInternalKeys(left, right)),
        Math.sign(referenceCompare(left, right)),
        `${left.toString('hex')} vs ${right.toString('hex')}`,
      );
    }
    const view = new Uint8Array(left.buffer, left.byteOffset, left.byteLength);
    assert.equal(compareInternalKeys(view, left), 0);
  }

  assert.throws(() => compareInternalKeys(Buffer.alloc(7), Buffer.alloc(8)), RangeError);
  assert.throws(() => compareInternalKeys(Buffer.alloc(8), Buffer.alloc(8, 2)), RangeError);
  const overflow = Buffer.alloc(8);
  overflow.writeBigUInt64LE(BigInt(Number.MAX_SAFE_INTEGER) + 1n << 8n | 1n);
  assert.throws(() => compareInternalKeys(overflow, Buffer.alloc(8)), RangeError);
  assert.throws(() => compareKeys('a', Buffer.from('a')), TypeError);
});

test('single-buffer WAL record encoders match a BigInt varint reference byte for byte', () => {
  const referenceVarint = (value) => {
    let remaining = BigInt(value);
    const bytes = [];
    do {
      const byte = Number(remaining & 0x7fn);
      remaining >>= 7n;
      bytes.push(remaining === 0n ? byte : byte | 0x80);
    } while (remaining !== 0n);
    return Buffer.from(bytes);
  };
  const referencePut = (seq, key, value) => Buffer.concat([
    Buffer.from([1]), referenceVarint(seq), referenceVarint(key.length), Buffer.from(key),
    referenceVarint(value.length), Buffer.from(value),
  ]);
  const referenceDelete = (seq, key) => Buffer.concat([
    Buffer.from([2]), referenceVarint(seq), referenceVarint(key.length), Buffer.from(key),
  ]);

  let state = 0x9e3779b9;
  const nextRandom = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  const sequences = [0, 1, 127, 128, 16384, 0xffffffff, 2 ** 35, Number.MAX_SAFE_INTEGER];
  for (let iteration = 0; iteration < 200; iteration += 1) {
    let seq = sequences[iteration % sequences.length];
    const key = Buffer.alloc(nextRandom() % 40);
    for (let index = 0; index < key.length; index += 1) key[index] = nextRandom() & 0xff;
    const value = Buffer.alloc(nextRandom() % 80);
    for (let index = 0; index < value.length; index += 1) value[index] = nextRandom() & 0xff;
    assert.deepEqual(encodePut(seq, key, value), referencePut(seq, key, value));
    assert.deepEqual(encodeDelete(seq, key), referenceDelete(seq, key));

    const ops = [];
    const parts = [Buffer.from([3]), referenceVarint(seq)];
    const count = nextRandom() % 8;
    seq = Math.min(seq, Number.MAX_SAFE_INTEGER - Math.max(0, count - 1));
    parts[1] = referenceVarint(seq);
    for (let opIndex = 0; opIndex < count; opIndex += 1) {
      if (nextRandom() % 2 === 0) {
        ops.push({ type: 'put', key, value });
        parts.push(Buffer.from([1]), referenceVarint(key.length), key, referenceVarint(value.length), value);
      } else {
        ops.push({ type: 'delete', key });
        parts.push(Buffer.from([2]), referenceVarint(key.length), key);
      }
    }
    parts.splice(2, 0, referenceVarint(ops.length));
    const encodedBatch = encodeBatch(seq, ops);
    assert.deepEqual(encodedBatch, Buffer.concat(parts));
    assert.equal(encodedBatch.length, Buffer.concat(parts).length);
    const decoded = decodeRecord(encodedBatch);
    assert.equal(decoded.ops.length, ops.length);
  }

  assert.throws(() => encodePut(-1, 'not-bytes', 'not-bytes'), RangeError);
  assert.throws(() => encodePut(1, 'not-bytes', Buffer.alloc(0)), TypeError);
  assert.throws(
    () => encodeBatch(1, [{ type: 'put', key: 'a', value: 'b' }, { type: 'put', key: 42, value: 'b' }]),
    TypeError,
  );
  assert.throws(() => encodeBatch(Number.MAX_SAFE_INTEGER, [{ type: 'delete', key: 'a' }, { type: 'delete', key: 'b' }]), RangeError);
});

test('LSMStore reuses Version-scoped SSTable readers and closes them before file cleanup', async (t) => {
  const directory = await temporaryDirectory(t);
  const store = await LSMStore.open(directory, {
    backgroundFlush: false,
    backgroundCompaction: false,
    closeFlush: false,
    compression: 'none',
  });
  t.after(() => store.close());

  for (let index = 0; index < 64; index += 1) {
    await store.put(`key:${String(index).padStart(4, '0')}`, `value:${index}`);
  }
  await store.flush();
  assert.deepEqual(await store.get('key:0042'), Buffer.from('value:42'));
  const current = store.versions.current;
  assert.equal(current._readers.size, 1);
  const currentFile = current.getFiles(0)[0];
  const cachedReader = await current._readers.get(currentFile.fileNumber);
  assert.equal(cachedReader.closed, false);

  for (let index = 0; index < 64; index += 1) {
    assert.deepEqual(await store.get(`key:${String(index).padStart(4, '0')}`), Buffer.from(`value:${index}`));
  }
  const scanned = [];
  for await (const [key, value] of store.scan('key:0040', 'key:0044')) {
    scanned.push([key.toString(), value.toString()]);
  }
  assert.deepEqual(scanned, [
    ['key:0040', 'value:40'], ['key:0041', 'value:41'],
    ['key:0042', 'value:42'], ['key:0043', 'value:43'],
  ]);
  assert.equal(cachedReader.closed, false, 'scans leave Version-owned readers open');
  assert.equal(current._readers.size, 1);
  assert.equal(store.blockCache.lookups > 0, true);

  const pinned = store.versions.acquire();
  const pinnedFile = pinned.getFiles(0)[0];
  const pinnedPath = pinned.filePath(pinnedFile);
  const pinnedReader = await pinned.reader(pinnedFile);
  for (let base = 64; base < 256; base += 64) {
    for (let index = base; index < base + 64; index += 1) {
      await store.put(`key:${String(index).padStart(4, '0')}`, `value:${index}`);
    }
    await store.flush();
  }
  await store.compact({ full: true });
  await store.versions.deleteObsoleteFiles();
  assert.equal(pinnedReader.closed, false, 'pinned historical Version keeps its reader open');

  pinned.unref();
  await store.versions.deleteObsoleteFiles();
  assert.equal(pinnedReader.closed, true, 'unreferenced Version closes its cached readers');
  await assert.rejects(fs.stat(pinnedPath), { code: 'ENOENT' });

  const liveFile = store.versions.current.levels.find((files) => files.length > 0)[0];
  const liveReader = await store.versions.current.reader(liveFile, store.blockCache);
  await store.close();
  assert.equal(liveReader.closed, true, 'store close releases cached SSTable handles');
});

test('Gorilla timestamp and float encoders produce byte-identical output to a BigInt reference', () => {
  const packReferenceBits = (bits) => {
    const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
    const bytes = new Uint8Array(padded.length / 8);
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Number.parseInt(padded.slice(index * 8, index * 8 + 8), 2);
    }
    return bytes;
  };
  const uint64Bits = (value) => BigInt.asUintN(64, value).toString(2).padStart(64, '0');
  const referenceTimestamps = (values) => {
    let bits = '';
    let previous;
    let previousDelta;
    for (const value of values) {
      const timestamp = BigInt(value);
      if (previous === undefined) {
        bits += uint64Bits(timestamp);
        previous = timestamp;
        continue;
      }
      const delta = BigInt.asIntN(64, timestamp - previous);
      if (previousDelta === undefined) {
        bits += uint64Bits(delta);
      } else {
        const dod = BigInt.asIntN(64, delta - previousDelta);
        if (dod === 0n) bits += '0';
        else if (dod >= -63n && dod <= 64n) bits += `10${(dod + 63n).toString(2).padStart(7, '0')}`;
        else if (dod >= -255n && dod <= 256n) bits += `110${(dod + 255n).toString(2).padStart(9, '0')}`;
        else if (dod >= -2047n && dod <= 2048n) bits += `1110${(dod + 2047n).toString(2).padStart(12, '0')}`;
        else bits += `1111${uint64Bits(dod)}`;
      }
      previousDelta = delta;
      previous = timestamp;
    }
    return packReferenceBits(bits);
  };
  const referenceFloats = (values) => {
    const scratch = new ArrayBuffer(8);
    const view = new DataView(scratch);
    let bits = '';
    let previous;
    let previousLeading = 0;
    let previousTrailing = 0;
    for (const value of values) {
      view.setFloat64(0, value, false);
      const current = view.getBigUint64(0, false);
      if (previous === undefined) {
        bits += uint64Bits(current);
        previous = current;
        previousLeading = 64;
        previousTrailing = 0;
        continue;
      }
      const xor = (current ^ previous) & 0xffffffffffffffffn;
      if (xor === 0n) {
        bits += '0';
        continue;
      }
      const hex = xor.toString(16).padStart(16, '0');
      const binary = [...hex].map((digit) => Number.parseInt(digit, 16).toString(2).padStart(4, '0')).join('');
      const leading = binary.indexOf('1');
      const trailing = binary.length - 1 - binary.lastIndexOf('1');
      if (previousLeading <= leading && previousTrailing <= trailing && previousLeading + previousTrailing < 64) {
        const length = 64 - previousLeading - previousTrailing;
        bits += `10${binary.slice(previousLeading, 64 - previousTrailing).padStart(length, '0')}`;
      } else {
        const clampedLeading = Math.min(leading, 63);
        const length = 64 - clampedLeading - trailing;
        const encodedLength = length === 64 ? '000000' : length.toString(2).padStart(6, '0');
        bits += `11${clampedLeading.toString(2).padStart(6, '0')}${encodedLength}${binary.slice(clampedLeading, 64 - trailing)}`;
        previousLeading = clampedLeading;
        previousTrailing = trailing;
      }
      previous = current;
    }
    return packReferenceBits(bits);
  };

  const timestampStreams = [
    [],
    [0],
    [1_700_000_000_000, 1_700_000_001_000, 1_700_000_002_000, 1_700_000_004_000],
    [-100, -50, -50, -100, 0, 10_000, -10_000],
    [0, -63, -64, -255, -256, -2047, -2048, 64, 65, 256, 257, 2048, 2049],
    [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER],
    [0, 1, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER],
    [-(2n ** 62n), 2n ** 62n, -(2n ** 62n), 2n ** 62n - 1n],
  ];
  for (const stream of timestampStreams) {
    const encoded = TimestampCodec.encode(stream);
    const useBigInt = stream.some((value) => typeof value === 'bigint');
    const payload = referenceTimestamps(stream);
    const expected = new Uint8Array(5 + payload.length);
    expected[0] = useBigInt ? 1 : 0;
    new DataView(expected.buffer).setUint32(1, stream.length, false);
    expected.set(payload, 5);
    assert.deepEqual(encoded, expected);
    assert.deepEqual(TimestampCodec.decode(encoded), stream);
  }
  const mixedBigInt = [1_700_000_000_000, 1_700_000_001_000n, 1_700_000_002_000];
  assert.deepEqual(TimestampCodec.decode(TimestampCodec.encode(mixedBigInt)), mixedBigInt.map(BigInt));

  const scratch = new ArrayBuffer(8);
  const view = new DataView(scratch);
  const fromBits = (bits) => {
    view.setBigUint64(0, bits, false);
    return view.getFloat64(0, false);
  };
  const floatStreams = [
    [],
    [0],
    [0, -0, 0, -0],
    [1, 1, 1, 1],
    [55, 56.813852430860756, 52.318, 49.7, 51.2, 53.9],
    [0, Number.MIN_VALUE, -Number.MIN_VALUE, Number.MAX_VALUE, -Number.MAX_VALUE],
    [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, 0],
    [fromBits(0x0000000000000001n), fromBits(0x000fffffffffffffn), fromBits(0x7ff8000000000001n)],
    [fromBits(0x3ff0000000000000n), fromBits(0x3ff0000000000001n), fromBits(0x3ff0000000000002n)],
    [fromBits(0x7fefffffffffffffn), fromBits(0x0010000000000000n), fromBits(0x8000000000000001n)],
  ];
  let seed = 123456789;
  const randomFloats = [];
  for (let index = 0; index < 2000; index += 1) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    const high = BigInt(seed);
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    const low = BigInt(seed);
    randomFloats.push(fromBits((high << 32n) | low));
  }
  floatStreams.push(randomFloats);
  floatStreams.push(Array.from({ length: 500 }, (_, index) => Math.sin(index / 7) * 100 + Math.cos(index / 13)));

  for (const stream of floatStreams) {
    const encoded = FloatCodec.encode(stream);
    const payload = referenceFloats(stream);
    const expected = new Uint8Array(4 + payload.length);
    new DataView(expected.buffer).setUint32(0, stream.length, false);
    expected.set(payload, 4);
    assert.deepEqual(encoded, expected);
    const decoded = FloatCodec.decode(encoded);
    assert.equal(decoded.length, stream.length);
    for (let index = 0; index < stream.length; index += 1) {
      view.setFloat64(0, stream[index], false);
      const expectedBits = view.getBigUint64(0, false);
      view.setFloat64(0, decoded[index], false);
      assert.equal(view.getBigUint64(0, false), expectedBits, `float index ${index}`);
    }
  }
});

test('streaming hash aggregation preserves accumulator semantics without materializing group rows', async () => {
  class CountingSource extends VectorOperator {
    constructor(rows) {
      super();
      this.rows = rows;
      this.collectCalled = false;
      this.closed = false;
      this.offset = 0;
      this.schema = [{ name: 'g', key: 'c0' }, { name: 'v', key: 'c1' }];
    }

    async open() { this.offset = 0; this.opened = true; }
    async next() {
      if (this.offset >= this.rows.length) return null;
      const batch = ColumnBatch.fromRows(this.rows.slice(this.offset, this.offset + 7), ['c0', 'c1']);
      this.offset += 7;
      return batch;
    }
    async collect() { this.collectCalled = true; return super.collect(); }
    async close() { this.closed = true; this.opened = false; }
  }

  const rows = [
    { c0: 'a', c1: 1 }, { c0: 'a', c1: 1 }, { c0: 'a', c1: null },
    { c0: 'b', c1: 2.5 }, { c0: 'b', c1: -0 }, { c0: 'b', c1: 7 },
    { c0: null, c1: 3 }, { c0: undefined, c1: 4 },
  ];
  const source = new CountingSource(rows);
  const result = await new HashAggregateOperator(source, {
    groupBy: [(row) => row.c0],
    aggregates: [
      { name: 'count', star: true },
      { name: 'count', args: [(row) => row.c1] },
      { name: 'count', args: [(row) => row.c1], distinct: true },
      { name: 'sum', args: [(row) => row.c1] },
      { name: 'sum', args: [(row) => row.c1], distinct: true },
      { name: 'avg', args: [(row) => row.c1] },
      { name: 'min', args: [(row) => row.c1] },
      { name: 'max', args: [(row) => row.c1] },
    ],
  }).collect();
  assert.equal(source.collectCalled, false, 'streams batches through next() instead of collect()');
  assert.equal(source.closed, true);
  assert.deepEqual(result.rows, [
    { c0: 'a', c1: 3, c2: 2, c3: 1, c4: 2, c5: 1, c6: 1, c7: 1, c8: 1 },
    { c0: 'b', c1: 3, c2: 3, c3: 3, c4: 9.5, c5: 9.5, c6: 9.5 / 3, c7: -0, c8: 7 },
    { c0: null, c1: 2, c2: 2, c3: 2, c4: 7, c5: 7, c6: 3.5, c7: 3, c8: 4 },
  ]);
  assert.ok(Object.is(result.rows[1].c7, -0));

  const emptySource = new CountingSource([]);
  const empty = await new HashAggregateOperator(emptySource, {
    aggregates: [{ name: 'sum', args: [(row) => row.c1] }, { name: 'count', star: true }],
  }).collect();
  assert.deepEqual(empty.rows, [{ c0: null, c1: 0 }]);

  const bigSum = await new HashAggregateOperator({ columns: [{ name: 'value', key: 'c0' }], rows: [{ c0: 1n }, { c0: 2n }] }, {
    aggregates: [{ name: 'sum', args: [(row) => row.c0] }],
  }).collect();
  assert.deepEqual(bigSum.rows, [{ c0: 3n }], 'bigint sums stay exact instead of rejecting with a TypeError');

  const typed = new Float64Array([5, 6, 7]);
  const batch = new ColumnBatch({ typed });
  assert.equal(batch.getColumn('typed'), typed);
  assert.deepEqual(Array.from(batch.nullMasks.typed), [0, 0, 0]);
  const sparse = ColumnBatch.fromRows([{ c0: 1 }], ['c0', 'c1']);
  assert.deepEqual(sparse.toRows(), [{ c0: 1, c1: null }]);
  const emptyTyped = ColumnBatch.fromRows([], ['c0']);
  assert.deepEqual(emptyTyped.columnNames, ['c0']);
  assert.equal(emptyTyped.size, 0);
});

test('RESP integer boundaries, stale-byte CRLF guard, and TSDB tombstoned latest sample', async (t) => {
  const parser = new RESPParser();
  const decoded = parser.push(Buffer.from([
    ':0\r\n:-0\r\n:007\r\n:-007\r\n:9007199254740991\r\n:9007199254740992\r\n',
    ':-9007199254740992\r\n:9223372036854775807\r\n',
  ].join('')));
  assert.deepEqual(decoded.slice(0, 4), [0, 0, 7, -7]);
  assert.ok(Object.is(decoded[1], 0), 'RESP :-0 decodes to positive zero like BigInt');
  assert.equal(decoded[4], Number.MAX_SAFE_INTEGER);
  assert.equal(decoded[5], 9007199254740992n);
  assert.equal(decoded[6], -9007199254740992n);
  assert.equal(decoded[7], 9223372036854775807n);
  for (const invalid of [':\r\n', ':-\r\n', ':+1\r\n', ': 1\r\n', ':1.0\r\n', '$9007199254740992\r\n']) {
    assert.throws(() => new RESPParser().push(Buffer.from(invalid)), RESPProtocolError, invalid);
  }

  const staleParser = new RESPParser();
  assert.deepEqual(staleParser.push(Buffer.from('PING\r\n')), [[Buffer.from('PING')]]);
  assert.deepEqual(staleParser.push(Buffer.from('\r')), []);
  assert.deepEqual(staleParser.push(Buffer.from('\n+OK\r\n')), ['OK']);

  const directory = await temporaryDirectory(t);
  const db = await TSDB.open(directory, { syncOnWrite: false });
  t.after(() => db.close());
  const labels = { host: 'a' };
  await db.ingest('cpu', labels, 1000, 10);
  await db.ingest('cpu', labels, 2000, 20);
  await db.ingest('cpu', labels, 3000, 30);
  assert.deepEqual(db.queryLatest([{ label: '__name__', operator: '=', value: 'cpu' }], { ts: 3000, lookbackMs: 5000 })[0].samples, [
    { timestamp: 3000, value: 30 },
  ]);
  await db.deleteSeries([{ label: '__name__', operator: '=', value: 'cpu' }], 3000, 3000);
  assert.deepEqual(db.queryLatest([{ label: '__name__', operator: '=', value: 'cpu' }], { ts: 3000, lookbackMs: 5000 })[0].samples, [
    { timestamp: 2000, value: 20 },
  ]);
  await db.deleteSeries([{ label: '__name__', operator: '=', value: 'cpu' }], 0, 3000);
  assert.deepEqual(db.queryLatest([{ label: '__name__', operator: '=', value: 'cpu' }], { ts: 3000, lookbackMs: 5000 }), []);
});
