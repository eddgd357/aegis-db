import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { crc32c, maskCrc } from '../src/storage/crc32.mjs';
import {
  BLOCK_SIZE,
  HEADER_SIZE,
  FULL,
  FIRST,
  MIDDLE,
  LAST,
  WALCorruptionError,
  WALReader,
  WALWriter,
  encodeBatch,
  encodeDelete,
  encodePut,
  decodeRecord,
} from '../src/storage/wal.mjs';

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-wal-'));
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

/**
 * @param {number} length
 * @param {number} seed
 * @returns {Buffer}
 */
function binaryPayload(length, seed = 1) {
  const random = mulberry32(seed);
  const result = Buffer.allocUnsafe(length);
  for (let index = 0; index < length; index += 1) {
    result[index] = Math.floor(random() * 256);
  }
  return result;
}

/**
 * @param {string} path
 * @param {Uint8Array[]} records
 * @param {{ syncOnWrite?: boolean, maxFileSize?: number }} [options]
 */
async function writeRecords(path, records, options) {
  const writer = new WALWriter(path, options);
  await writer.open();
  for (const record of records) {
    await writer.append(record);
  }
  await writer.close();
}

/** @param {Buffer[]} actual @param {Uint8Array[]} expected */
function assertReplay(actual, expected) {
  assert.equal(actual.length, expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    assert.deepEqual(actual[index], Buffer.from(expected[index]), `record ${index}`);
  }
}

test('physical framing uses masked CRC32C over type and payload', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'single.wal');
  const payloads = [Buffer.alloc(0), Buffer.from('hello'), Buffer.from([0, 255, 1, 128])];
  const writer = new WALWriter(path);
  await writer.open();

  let expectedOffset = 0;
  for (const payload of payloads) {
    const result = await writer.append(payload);
    assert.deepEqual(result, {
      offset: expectedOffset,
      blockNumber: 0,
      bytesWritten: HEADER_SIZE + payload.length,
    });
    expectedOffset += result.bytesWritten;
    assert.equal(writer.size, expectedOffset);
  }
  await writer.close();

  const raw = await fs.readFile(path);
  let offset = 0;
  for (const payload of payloads) {
    const type = raw[offset + 6];
    const length = raw.readUInt16LE(offset + 4);
    assert.equal(type, FULL);
    assert.equal(length, payload.length);
    assert.deepEqual(raw.subarray(offset + HEADER_SIZE, offset + HEADER_SIZE + length), payload);
    const checksum = maskCrc(crc32c(payload, crc32c(Uint8Array.of(type))));
    assert.equal(raw.readUInt32LE(offset), checksum);
    offset += HEADER_SIZE + length;
  }

  const reader = new WALReader(path);
  const result = await reader.readAll();
  assertReplay(result, payloads);
  assert.equal(result.records, result);
  assert.deepEqual(result.diagnostics, {
    corruptedOffset: null,
    droppedFragments: 0,
    recoveredRecords: payloads.length,
    reason: null,
    validOffset: raw.length,
    fileSize: raw.length,
  });
  assert.equal(result.corruption, null);
  assert.deepEqual(reader.readAllSync(), result);
  assertReplay([...reader], payloads);

  const asynchronouslyRead = [];
  for await (const record of reader) {
    asynchronouslyRead.push(record);
  }
  assertReplay(asynchronouslyRead, payloads);
});

test('records leaving 0, 1..6, 7, and 8 bytes at block boundaries replay exactly', async (t) => {
  const directory = await temporaryDirectory(t);
  const trailingBytes = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  for (const remainder of trailingBytes) {
    const path = join(directory, `boundary-${remainder}.wal`);
    const filler = binaryPayload(BLOCK_SIZE - HEADER_SIZE - remainder, remainder + 10);
    const sentinel = Buffer.from([0xde, 0xad, 0xbe, 0xef, remainder]);
    const writer = new WALWriter(path);
    await writer.open();
    await writer.append(filler);
    assert.equal(writer.size, BLOCK_SIZE - remainder);
    const result = await writer.append(sentinel);
    await writer.close();

    const expectedBlockOffset = remainder === 7 || remainder === 8 ? BLOCK_SIZE - remainder : 0;
    assert.equal(result.offset % BLOCK_SIZE, expectedBlockOffset);
    assertReplay(await new WALReader(path).readAll(), [filler, sentinel]);
    const raw = await fs.readFile(path);
    if (remainder >= 1 && remainder <= 6) {
      assert.deepEqual(raw.subarray(BLOCK_SIZE - remainder, BLOCK_SIZE), Buffer.alloc(remainder));
      assert.equal(result.offset, BLOCK_SIZE);
      assert.equal(result.bytesWritten, remainder + HEADER_SIZE + sentinel.length);
    } else if (remainder === 7) {
      assert.equal(raw[BLOCK_SIZE - 7 + 6], FIRST);
      assert.equal(raw.readUInt16LE(BLOCK_SIZE - 7 + 4), 0);
      assert.equal(raw[BLOCK_SIZE + 6], LAST);
      assert.deepEqual(raw.subarray(BLOCK_SIZE + 7), sentinel);
    } else if (remainder === 8) {
      assert.equal(raw[BLOCK_SIZE - 8 + 6], FIRST);
      assert.equal(raw.readUInt16LE(BLOCK_SIZE - 8 + 4), 1);
      assert.equal(raw[BLOCK_SIZE + 6], LAST);
    }
  }
});

test('large records span five or more blocks with FIRST, MIDDLE, and LAST fragments', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'large.wal');
  const prefix = Buffer.from('before-large-record');
  const large = binaryPayload(BLOCK_SIZE * 5 + 123, 0x12345678);
  const suffix = Buffer.from('after-large-record');
  const writer = new WALWriter(path);
  await writer.open();
  await writer.append(prefix);
  const largeWrite = await writer.append(large);
  await writer.append(suffix);
  await writer.close();

  assert.equal(largeWrite.offset, HEADER_SIZE + prefix.length);
  assert.equal(largeWrite.blockNumber, 0);
  assert.ok(largeWrite.bytesWritten > large.length + HEADER_SIZE * 5);

  const raw = await fs.readFile(path);
  const types = [];
  let offset = largeWrite.offset;
  let reconstructedLength = 0;
  while (offset < raw.length) {
    const type = raw[offset + 6];
    const length = raw.readUInt16LE(offset + 4);
    types.push(type);
    reconstructedLength += length;
    offset += HEADER_SIZE + length;
    if (type === LAST) {
      break;
    }
    if (offset % BLOCK_SIZE < HEADER_SIZE && offset % BLOCK_SIZE !== 0) {
      offset += BLOCK_SIZE - (offset % BLOCK_SIZE);
    }
  }
  assert.equal(types[0], FIRST);
  assert.equal(types.at(-1), LAST);
  assert.ok(types.length >= 6);
  assert.ok(types.slice(1, -1).every((type) => type === MIDDLE));
  assert.equal(reconstructedLength, large.length);
  assertReplay(await new WALReader(path).readAll(), [prefix, large, suffix]);
});

test('appendBatch is contiguous, reopen appends, and rotation and size thresholds work', async (t) => {
  const directory = await temporaryDirectory(t);
  const firstPath = join(directory, 'first.wal');
  const secondPath = join(directory, 'second.wal');
  const writer = new WALWriter(firstPath, { syncOnWrite: true, maxFileSize: 50 });
  await writer.open();
  assert.equal(writer.closed, false);
  assert.equal(writer.shouldRotate, false);

  const batch = [Buffer.from('a'), Buffer.from('bb'), Buffer.from('ccc')];
  const batchResults = await writer.appendBatch(batch);
  assert.equal(batchResults.length, batch.length);
  assert.equal(batchResults[1].offset, batchResults[0].offset + batchResults[0].bytesWritten);
  await Promise.all([writer.append(Buffer.from('parallel-1')), writer.append(Buffer.from('parallel-2'))]);
  await writer.sync();
  assert.equal(writer.size > 50, true);
  assert.equal(writer.shouldRotate, true);
  assert.equal(writer.isFull, true);
  await writer.close();
  assert.equal(writer.closed, true);
  await writer.close();

  await writer.open();
  await writer.append(Buffer.from('after-reopen'));
  assert.equal(writer.path, firstPath);
  await writer.rotate(secondPath);
  assert.equal(writer.path, secondPath);
  assert.equal(writer.size, 0);
  assert.equal(writer.shouldRotate, false);
  await writer.appendBatch([]);
  await writer.append(Buffer.from('rotated'));
  await writer.close();

  const firstRecords = await new WALReader(firstPath).readAll();
  assertReplay(firstRecords, [...batch, Buffer.from('parallel-1'), Buffer.from('parallel-2'), Buffer.from('after-reopen')]);
  assertReplay(await new WALReader(secondPath).readAll(), [Buffer.from('rotated')]);
});

test('structured put and delete codecs preserve binary fields and large sequences', () => {
  const key = Buffer.from([0, 1, 2, 0, 255]);
  const value = new Uint8Array([255, 0, 128, 4, 3]);
  const seq = 0x1fffffffffffff;
  assert.deepEqual(decodeRecord(encodePut(seq, key, value)), {
    type: 'put', seq, key, value: Buffer.from(value),
  });
  assert.deepEqual(decodeRecord(encodeDelete(seq, new Uint8Array())), {
    type: 'delete', seq, key: Buffer.alloc(0),
  });
  assert.deepEqual(decodeRecord(encodePut(0, Buffer.alloc(0), Buffer.alloc(0))), {
    type: 'put', seq: 0, key: Buffer.alloc(0), value: Buffer.alloc(0),
  });
});

test('batch codec roundtrips empty keys, empty values, binary bytes, and consecutive sequences', () => {
  const operations = [
    { type: 'put', key: Buffer.alloc(0), value: Buffer.alloc(0) },
    { type: 'delete', key: Buffer.from([0, 255, 0]) },
    { type: 'put', key: new Uint8Array([1, 2, 3]), value: new Uint8Array([9, 0, 8, 255]) },
  ];
  const decoded = decodeRecord(encodeBatch(0xfffffffe, operations));
  assert.equal(decoded.type, 'batch');
  assert.equal(decoded.seq, 0xfffffffe);
  assert.equal(decoded.ops.length, operations.length);
  for (let index = 0; index < operations.length; index += 1) {
    assert.equal(decoded.ops[index].type, operations[index].type);
    assert.equal(decoded.ops[index].seq, 0xfffffffe + index);
    assert.deepEqual(decoded.ops[index].key, Buffer.from(operations[index].key));
    if (operations[index].type === 'put') {
      assert.deepEqual(decoded.ops[index].value, Buffer.from(operations[index].value));
    }
  }
  assert.deepEqual(decodeRecord(encodeBatch(7, [])), { type: 'batch', seq: 7, ops: [] });
});

test('codec rejects malformed, truncated, overflowing, and trailing data', () => {
  const validPut = encodePut(1, Buffer.from('key'), Buffer.from('value'));
  for (let length = 0; length < validPut.length; length += 1) {
    assert.throws(() => decodeRecord(validPut.subarray(0, length)), RangeError);
  }
  assert.throws(() => decodeRecord(Buffer.concat([validPut, Buffer.from([0])])), /trailing/i);
  assert.throws(() => decodeRecord(Buffer.from([99, 0])), /unknown/i);
  assert.throws(() => decodeRecord(Buffer.from([1, 0x80])), /truncated varint/i);
  assert.throws(() => decodeRecord(Buffer.from([1, ...new Array(10).fill(0x80), 0])), /too long/i);
  assert.throws(() => decodeRecord(encodeBatch(1, [{ type: 'put', key: Buffer.alloc(0), value: Buffer.alloc(0) }]).subarray(0, -1)), RangeError);

  assert.throws(() => encodePut(-1, Buffer.alloc(0), Buffer.alloc(0)), RangeError);
  assert.throws(() => encodeDelete(Number.MAX_SAFE_INTEGER + 1, Buffer.alloc(0)), RangeError);
  assert.throws(() => encodePut(1, 'key', Buffer.alloc(0)), TypeError);
  assert.throws(() => encodePut(1, Buffer.alloc(0), null), TypeError);
  assert.throws(() => encodeBatch(1, null), TypeError);
  assert.throws(() => encodeBatch(Number.MAX_SAFE_INTEGER, [
    { type: 'delete', key: Buffer.alloc(0) },
    { type: 'delete', key: Buffer.alloc(0) },
  ]), RangeError);
  assert.throws(() => encodeBatch(1, [{ type: 'unknown', key: Buffer.alloc(0) }]), TypeError);
});

test('torn writes at 18 header, payload, and fragment offsets recover only intact records', async (t) => {
  const directory = await temporaryDirectory(t);
  const intact = [binaryPayload(31, 10), binaryPayload(173, 11), binaryPayload(19, 12)];
  const tail = binaryPayload(BLOCK_SIZE * 2 + 79, 13);
  const originalPath = join(directory, 'original.wal');
  await writeRecords(originalPath, [...intact, tail]);
  const original = await fs.readFile(originalPath);
  const intactOnlyPath = join(directory, 'intact.wal');
  await writeRecords(intactOnlyPath, intact);
  const tailOffset = (await fs.stat(intactOnlyPath)).size;

  const cuts = [
    1, 2, 3, 6, 7, 8, 9, 31, 100,
    BLOCK_SIZE - tailOffset - 1,
    BLOCK_SIZE - tailOffset,
    BLOCK_SIZE - tailOffset + 1,
    BLOCK_SIZE - tailOffset + 7,
    BLOCK_SIZE - tailOffset + 100,
    BLOCK_SIZE * 2 - tailOffset + 3,
    BLOCK_SIZE * 2 - tailOffset + 50,
    original.length - tailOffset - 2,
    original.length - tailOffset - 1,
  ].filter((cut, index, all) => cut > 0 && cut < original.length - tailOffset && all.indexOf(cut) === index);
  assert.ok(cuts.length >= 15);

  for (const [index, cut] of cuts.entries()) {
    const path = join(directory, `torn-${index}.wal`);
    await fs.writeFile(path, original.subarray(0, tailOffset + cut));
    const reader = new WALReader(path);
    const result = await reader.readAll();
    assertReplay(result, intact);
    assert.equal(result.corruptedOffset, tailOffset, `cut ${cut}`);
    assert.equal(result.recoveredRecords, intact.length);
    assert.ok(result.droppedFragments >= 1);
    assert.ok(['partial-header', 'truncated-payload', 'incomplete-record'].includes(result.reason));
    assert.throws(
      () => reader.readAllSync({ strict: true }),
      (error) => error instanceof WALCorruptionError
        && error.offset === tailOffset
        && error.details.recoveredRecords === intact.length,
    );
    await assert.rejects(reader.readAll({ strict: true }), WALCorruptionError);

    const recovery = await reader.truncateToValid();
    assert.equal(recovery.truncated, true);
    assert.equal(recovery.size, tailOffset);
    assert.equal((await fs.stat(path)).size, tailOffset);
  }
});

test('checksum damage in FULL and multi-fragment records drops the whole logical tail', async (t) => {
  const directory = await temporaryDirectory(t);
  const intact = [Buffer.from('one'), Buffer.from('two'), Buffer.from('three')];
  for (const large of [false, true]) {
    const path = join(directory, large ? 'flip-large.wal' : 'flip-full.wal');
    const tail = large ? binaryPayload(BLOCK_SIZE * 2 + 20, 40) : binaryPayload(100, 41);
    await writeRecords(path, [...intact, tail]);
    const validSize = (await fs.stat(path)).size;
    const raw = await fs.readFile(path);
    const tailResultOffset = large
      ? validSize - tail.length - HEADER_SIZE * 3
      : validSize - tail.length - HEADER_SIZE;
    const flipOffset = large ? tailResultOffset + BLOCK_SIZE + 20 : tailResultOffset + HEADER_SIZE + 7;
    raw[flipOffset] ^= 0x80;
    await fs.writeFile(path, raw);

    const result = await new WALReader(path).readAll();
    assert.equal(result.reason, 'checksum-mismatch');
    assert.equal(result.recoveredRecords, intact.length);
    assert.ok(result.droppedFragments >= 1);
    assertReplay(result, intact);
    assert.throws(() => new WALReader(path).readAllSync({ strict: true }), (error) => {
      assert.ok(error instanceof WALCorruptionError);
      assert.equal(error.reason, 'checksum-mismatch');
      assert.equal(error.corruptedOffset, result.corruptedOffset);
      assert.ok(error.details);
      return true;
    });
  }
});

test('partial headers and invalid fragment sequences are diagnosed and strict mode throws', async (t) => {
  const directory = await temporaryDirectory(t);
  const validPath = join(directory, 'valid.wal');
  await writeRecords(validPath, [Buffer.from('valid')]);
  const valid = await fs.readFile(validPath);

  const partialPath = join(directory, 'partial.wal');
  await fs.writeFile(partialPath, Buffer.concat([valid, Buffer.from([1, 2, 3])]));
  const partial = await new WALReader(partialPath).readAll();
  assert.equal(partial.reason, 'partial-header');
  assert.equal(partial.corruptedOffset, valid.length);
  assert.equal(partial.droppedFragments, 1);
  assert.throws(() => new WALReader(partialPath).readAllSync({ strict: true }), WALCorruptionError);

  const zeroPartialPath = join(directory, 'zero-partial.wal');
  await fs.writeFile(zeroPartialPath, Buffer.concat([valid, Buffer.alloc(4)]));
  const zeroPartial = await new WALReader(zeroPartialPath).readAll();
  assert.equal(zeroPartial.reason, 'partial-header');
  assert.equal(zeroPartial.corruptedOffset, valid.length);
  assert.equal(zeroPartial.droppedFragments, 1);

  const sequencePath = join(directory, 'sequence.wal');
  const type = MIDDLE;
  const payload = Buffer.from('orphan');
  const frame = Buffer.alloc(HEADER_SIZE + payload.length);
  frame.writeUInt32LE(maskCrc(crc32c(payload, crc32c(Uint8Array.of(type)))), 0);
  frame.writeUInt16LE(payload.length, 4);
  frame[6] = type;
  frame.set(payload, HEADER_SIZE);
  await fs.writeFile(sequencePath, Buffer.concat([valid, frame]));
  const reader = new WALReader(sequencePath);
  const result = await reader.readAll();
  assert.equal(result.reason, 'invalid-fragment-sequence');
  assert.equal(result.corruptedOffset, valid.length);
  assert.equal(result.droppedFragments, 1);
  assertReplay(result, [Buffer.from('valid')]);
  assert.throws(() => reader.readAllSync({ strict: true }), WALCorruptionError);
});

test('append after synchronous crash recovery produces a clean replayable log', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'recover-sync.wal');
  const records = [Buffer.from('first'), Buffer.from('second'), binaryPayload(500, 55)];
  await writeRecords(path, records);
  const raw = await fs.readFile(path);
  const validSize = HEADER_SIZE + records[0].length + HEADER_SIZE + records[1].length;
  await fs.writeFile(path, raw.subarray(0, validSize + 11));

  const reader = new WALReader(path);
  const recovery = reader.truncateToValidSync();
  assert.equal(recovery.truncated, true);
  assert.equal(recovery.size, validSize);
  assert.equal(reader.truncateToValidSync().truncated, false);

  const writer = new WALWriter(path, { syncOnWrite: true });
  await writer.open();
  assert.equal(writer.size, validSize);
  await writer.append(Buffer.from('replacement'));
  await writer.close();
  assertReplay(await reader.readAll({ strict: true }), [records[0], records[1], Buffer.from('replacement')]);
});

test('rotation, tail recovery, and 5,000 mixed records replay byte for byte', async (t) => {
  const directory = await temporaryDirectory(t);
  const paths = [join(directory, '000.wal'), join(directory, '001.wal'), join(directory, '002.wal')];
  const random = mulberry32(0xa6615);
  const records = [];
  for (let index = 0; index < 5000; index += 1) {
    let length;
    if (index % 499 === 0) {
      length = BLOCK_SIZE * 2 + index % 997;
    } else if (index % 17 === 0) {
      length = 1000 + Math.floor(random() * 5000);
    } else {
      length = index % 29 === 0 ? 0 : Math.floor(random() * 300);
    }
    records.push(binaryPayload(length, index + 1000));
  }

  let writer = new WALWriter(paths[0]);
  await writer.open();
  for (let index = 0; index < records.length; index += 1) {
    if (index === 1700 || index === 3500) {
      const nextPath = paths[index === 1700 ? 1 : 2];
      await writer.rotate(nextPath);
    }
    if (index % 113 === 0) {
      await writer.appendBatch(records.slice(index, Math.min(index + 3, records.length)));
      index += Math.min(2, records.length - index - 1);
    } else {
      await writer.append(records[index]);
    }
  }
  await writer.close();

  const lastRaw = await fs.readFile(paths[2]);
  await fs.writeFile(paths[2], lastRaw.subarray(0, -13));
  const reader = new WALReader(paths[2]);
  const recovery = await reader.truncateToValid();
  assert.equal(recovery.truncated, true);
  const recoveredLast = [...await reader.readAll()];
  const expectedLast = records.slice(3500, -1);
  assert.equal(recoveredLast.length, expectedLast.length, JSON.stringify(recovery));
  assertReplay(recoveredLast, expectedLast);

  const replacement = Buffer.from('replacement-after-stress-crash');
  writer = new WALWriter(paths[2], { syncOnWrite: true });
  await writer.open();
  await writer.append(replacement);
  await writer.close();

  const replayed = [];
  for (const path of paths) {
    const result = await new WALReader(path).readAll({ strict: true });
    replayed.push(...result);
  }
  assertReplay(replayed, [...records.slice(0, -1), replacement]);
});

test('missing and empty logs are clean and public inputs and lifecycle are validated', async (t) => {
  const directory = await temporaryDirectory(t);
  const missing = new WALReader(join(directory, 'missing.wal'));
  const result = await missing.readAll();
  assert.equal(result.length, 0);
  assert.equal(result.reason, null);
  assert.equal(result.fileSize, 0);
  assert.equal((await missing.truncateToValid()).truncated, false);

  assert.throws(() => new WALWriter(''), TypeError);
  assert.throws(() => new WALReader(''), TypeError);
  assert.throws(() => new WALWriter(join(directory, 'x'), null), TypeError);
  assert.throws(() => new WALWriter(join(directory, 'x'), { syncOnWrite: 1 }), TypeError);
  assert.throws(() => new WALWriter(join(directory, 'x'), { maxFileSize: -1 }), RangeError);
  assert.throws(() => new WALWriter(join(directory, 'x'), { maxFileSize: 1.5 }), RangeError);
  assert.throws(() => new WALReader(join(directory, 'x'), { strict: 'yes' }), TypeError);

  const writer = new WALWriter(join(directory, 'lifecycle.wal'));
  await assert.rejects(writer.append(Buffer.from('x')), /not open/i);
  await assert.rejects(writer.sync(), /not open/i);
  await writer.open();
  await assert.rejects(writer.append('not bytes'), TypeError);
  await assert.rejects(writer.appendBatch(null), TypeError);
  await writer.close();
  await assert.rejects(writer.rotate(join(directory, 'other.wal')), /not open/i);
  assert.throws(() => missing.readAllSync(null), TypeError);
  assert.throws(() => missing.readAllSync({ strict: 1 }), TypeError);
});
