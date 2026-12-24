import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  COLUMN_FILE_HEADER_SIZE,
  openColumnFile,
  writeColumnFile,
} from '../src/columnar/column-file.mjs';
import { crc32c } from '../src/storage/crc32.mjs';
import { avg, movingAverage, StreamingQuantileEstimator } from '../src/tsdb/analytics.mjs';
import { PersistentBlock } from '../src/tsdb/block.mjs';
import {
  GorillaChunkDecoder,
  GorillaChunkEncoder,
  Simple8b,
  Varint,
} from '../src/tsdb/compression.mjs';
import { BitReader } from '../src/tsdb/compression/bit-stream.mjs';
import { readFloats } from '../src/tsdb/compression/float.mjs';
import { readTimestamps } from '../src/tsdb/compression/timestamp.mjs';
import { canonicalSeriesKey, InvertedIndex } from '../src/tsdb/index.mjs';
import { HeadBlock, TSDB, TSDBWAL } from '../src/tsdb/tsdb.mjs';

const DECODED_VALUE_LIMIT = 16 * 1024 * 1024;
const METADATA_LIMIT = 64 * 1024 * 1024;

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-audit-c14-'));
  t.after(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

/** @param {number} timestamp @param {number} value */
function sample(timestamp, value = 1) {
  return { timestamp, value };
}

/** @param {string} directory @param {number} value */
async function createUncheckedBlock(directory, value) {
  const blockDirectory = join(directory, 'block-unchecked');
  await fs.mkdir(blockDirectory, { recursive: true });
  const chunks = GorillaChunkEncoder.encode([sample(1, value)]);
  const payload = new TextEncoder().encode(JSON.stringify({
    series: [{ id: 0, labels: {}, offset: 0, length: chunks.length }],
    inverted: {},
  }));
  const index = new Uint8Array(16 + payload.length + 4);
  index.set([0x41, 0x47, 0x54, 0x42], 0);
  index[4] = 1;
  const view = new DataView(index.buffer);
  view.setUint16(6, 16, false);
  view.setUint32(8, payload.length, false);
  view.setUint32(12, crc32c(chunks), false);
  index.set(payload, 16);
  view.setUint32(index.length - 4, crc32c(index.subarray(0, -4)), false);
  const metadata = {
    id: 'unchecked', minTime: 1, maxTime: 1, numSeries: 1, numSamples: 1,
    compactionLevel: 0, resolutionMs: 0, createdAt: 1, parents: [],
  };
  await Promise.all([
    fs.writeFile(join(blockDirectory, 'chunks.bin'), chunks),
    fs.writeFile(join(blockDirectory, 'index.bin'), index),
    fs.writeFile(join(blockDirectory, 'meta.json'), JSON.stringify(metadata)),
  ]);
  return blockDirectory;
}

test('timestamp, float, and Simple8b decoders bound expanded output before allocation', () => {
  const count = DECODED_VALUE_LIMIT + 1;
  const timestampBits = 128 + count - 2;
  assert.throws(() => readTimestamps(
    new BitReader(new Uint8Array(Math.ceil(timestampBits / 8))), count, false,
  ), /decoded value limit/);
  const floatBits = 64 + count - 1;
  assert.throws(() => readFloats(
    new BitReader(new Uint8Array(Math.ceil(floatBits / 8))), count,
  ), /decoded value limit/);

  const countBytes = Varint.encode(count);
  const packed = new Uint8Array(1 + countBytes.length + Math.ceil(count / 240) * 8);
  packed.set(countBytes, 1);
  assert.throws(() => Simple8b.decode(packed), /decoded value limit/);
});

test('Simple8b rejects hidden run payloads and partial words while varints require canonical form', () => {
  const runs = Simple8b.encode(new Array(240).fill(0));
  const view = new DataView(runs.buffer, runs.byteOffset, runs.byteLength);
  const wordOffset = runs.length - 8;
  view.setBigUint64(wordOffset, view.getBigUint64(wordOffset, false) | 1n, false);
  assert.throws(() => Simple8b.decode(runs), /run payload/);

  const partial = Simple8b.encode([1, 2]).slice();
  partial[1] = 1;
  assert.throws(() => Simple8b.decode(partial), /declared value count/);
  assert.throws(() => Varint.decode(Uint8Array.of(0x80, 0)), /non-canonical/);
  assert.deepEqual(Simple8b.decode(Simple8b.encode([0, 1, 2, 3])), [0, 1, 2, 3]);
  assert.equal(Varint.decode(Varint.encode(300)), 300);
});

test('numeric Gorilla ranges compare bigint bounds without lossy number conversion', () => {
  const bytes = GorillaChunkEncoder.encode([
    sample(Number.MIN_SAFE_INTEGER, 1),
    sample(0, 2),
    sample(Number.MAX_SAFE_INTEGER, 3),
  ]);
  const decoder = new GorillaChunkDecoder(bytes);
  assert.deepEqual(decoder.decodeRange(
    BigInt(Number.MAX_SAFE_INTEGER) + 1n,
    BigInt(Number.MAX_SAFE_INTEGER) + 2n,
  ), []);
  assert.deepEqual(decoder.decodeRange(
    BigInt(Number.MIN_SAFE_INTEGER) - 2n,
    BigInt(Number.MIN_SAFE_INTEGER) - 1n,
  ), []);
  assert.deepEqual(decoder.decodeRange(
    BigInt(Number.MAX_SAFE_INTEGER), BigInt(Number.MAX_SAFE_INTEGER),
  ), [sample(Number.MAX_SAFE_INTEGER, 3)]);
});

test('series keys are injective for structural label names and survive block reopen', async (t) => {
  const ordinary = { a: '1', b: '2' };
  const structural = { 'a="1",b': '2' };
  assert.notEqual(canonicalSeriesKey(ordinary), canonicalSeriesKey(structural));
  assert.equal(canonicalSeriesKey(ordinary), 'a="1",b="2"');

  const index = new InvertedIndex();
  assert.equal(index.getOrCreateSeries(ordinary), 0);
  assert.equal(index.getOrCreateSeries(structural), 1);
  assert.deepEqual(index.findSeries([]), [0, 1]);

  const directory = await temporaryDirectory(t);
  const block = await PersistentBlock.create(directory, [
    { labels: ordinary, samples: [sample(1, 10)] },
    { labels: structural, samples: [sample(2, 20)] },
  ], { id: 'structural', createdAt: 1 });
  const loaded = await PersistentBlock.open(block.directory);
  assert.equal(loaded.numSeries, 2);
  assert.deepEqual(new Set(loaded.allSeries().map((series) => canonicalSeriesKey(series.labels))),
    new Set([canonicalSeriesKey(ordinary), canonicalSeriesKey(structural)]));
});

test('legacy colliding tombstone keys migrate to every matching canonical series', async (t) => {
  const directory = await temporaryDirectory(t);
  await PersistentBlock.create(directory, [
    { labels: { a: '1', b: '2' }, samples: [sample(1, 10)] },
    { labels: { 'a="1",b': '2' }, samples: [sample(2, 20)] },
  ], { id: 'legacy', createdAt: 1 });
  await fs.writeFile(join(directory, 'tombstones.json'), JSON.stringify([
    { key: 'a="1",b="2"', startTs: 0, endTs: 10 },
  ]));
  const db = await TSDB.open(directory, { syncOnWrite: false });
  t.after(() => db.close());
  assert.deepEqual(db.query([], 0, 10), []);
  assert.equal(db.stats().tombstones, 2);
});

test('persistent block reopen rejects non-finite decoded values', async (t) => {
  const directory = await temporaryDirectory(t);
  for (const value of [NaN, Infinity, -Infinity]) {
    const block = await createUncheckedBlock(directory, value);
    await assert.rejects(PersistentBlock.open(block), /finite number/);
    await fs.rm(block, { recursive: true });
  }
  const valid = await createUncheckedBlock(directory, Number.MAX_VALUE);
  assert.deepEqual((await PersistentBlock.open(valid)).allSeries()[0].samples, [
    sample(1, Number.MAX_VALUE),
  ]);
});

test('WAL validates records and bounds recovery and append file sizes', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'bounded.wal');
  const wal = new TSDBWAL(path, { syncOnWrite: false, maxFileSize: 32 });
  for (const record of [null, undefined, [], { toJSON: () => null }]) {
    assert.throws(() => wal.append(record), /record must|serialize to an object/);
  }

  await fs.writeFile(path, new Uint8Array(33));
  await assert.rejects(wal.open(), /file size limit/);
  await wal.close();

  const capped = new TSDBWAL(join(directory, 'capped.wal'), {
    syncOnWrite: false, maxFileSize: 16,
  });
  await capped.open();
  await assert.rejects(capped.append({ type: 'append' }), /append exceeds/);
  assert.throws(() => capped.appendBatch([{ type: 'append' }]), /batch exceeds/);
  assert.equal((await fs.stat(capped.path)).size, 0);
  await capped.close();

  const unknownPath = join(directory, 'unknown', 'head.wal');
  const unknown = new TSDBWAL(unknownPath, { syncOnWrite: false });
  await fs.mkdir(join(directory, 'unknown'));
  await unknown.open();
  await unknown.append({ type: 'future-record' });
  await unknown.close();
  await assert.rejects(TSDB.open(join(directory, 'unknown')), /unsupported TSDB WAL record type/);
});

test('partial writes and sync failures roll back rejected TSDB batches before retry and reopen', async (t) => {
  for (const failure of ['write', 'sync']) {
    const directory = await temporaryDirectory(t);
    const db = await TSDB.open(directory, { syncOnWrite: failure === 'sync' });
    const handle = db._wal._handle;
    let faultMock;
    if (failure === 'write') {
      const original = handle.write.bind(handle);
      let injected = false;
      faultMock = t.mock.method(handle, 'write', async (bytes, offset, length, position) => {
        if (!injected) {
          injected = true;
          await original(bytes, offset, Math.min(12, length), position);
          throw new Error('injected partial TSDB WAL write');
        }
        return original(bytes, offset, length, position);
      });
    } else {
      const original = handle.sync.bind(handle);
      let injected = false;
      faultMock = t.mock.method(handle, 'sync', async () => {
        if (!injected) {
          injected = true;
          throw new Error('injected TSDB WAL sync failure');
        }
        return original();
      });
    }
    await assert.rejects(db.ingestBatch([
      { metric: 'cpu', labels: { host: 'a' }, timestamp: 1, value: 7 },
      { metric: 'cpu', labels: { host: 'b' }, timestamp: 2, value: 8 },
    ]), new RegExp(`injected .*${failure}`));
    assert.deepEqual(db.query([], 0, 10), []);
    assert.equal((await fs.stat(db._wal.path)).size, 0);
    faultMock.mock.restore();

    await db.ingest('cpu', { host: 'a' }, 1, 7);
    await db.close();
    const reopened = await TSDB.open(directory, { syncOnWrite: false });
    t.after(() => reopened.close());
    assert.deepEqual(reopened.query([], 0, 10), [{
      labels: { __name__: 'cpu', host: 'a' }, samples: [sample(1, 7)],
    }]);
    await reopened.close();
  }
});

test('rollback failure poisons later WAL appends until an explicit reset', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'poisoned.wal');
  const wal = new TSDBWAL(path, { syncOnWrite: false });
  await wal.open();
  const handle = wal._handle;
  const originalWrite = handle.write.bind(handle);
  const writeMock = t.mock.method(handle, 'write', async (bytes, offset, length, position) => {
    await originalWrite(bytes, offset, Math.min(12, length), position);
    throw new Error('injected unrecoverable write');
  });
  const truncateMock = t.mock.method(fs, 'truncate', async () => {
    throw new Error('injected rollback failure');
  });
  await assert.rejects(wal.append({ type: 'append', labels: {}, timestamp: 1, value: 1 }), AggregateError);
  await assert.rejects(wal.append({ type: 'append', labels: {}, timestamp: 2, value: 2 }), /poisoned/);
  writeMock.mock.restore();
  truncateMock.mock.restore();

  await wal.reset();
  await wal.append({ type: 'append', labels: {}, timestamp: 3, value: 3 });
  await wal.close();
  const recovered = new TSDBWAL(path, { syncOnWrite: false });
  await recovered.open();
  t.after(() => recovered.close());
  assert.equal(recovered.records.length, 1);
  assert.equal(recovered.records[0].timestamp, 3);
});

test('column operators reject prototype names and Bloom probes tolerate mismatched types', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'operators.acf');
  await writeColumnFile(path, [{ name: 'id', type: 'int32' }], [{ id: 1 }], { bloomFilters: true });
  const reader = await openColumnFile(path);
  t.after(() => reader.close());
  for (const op of ['__proto__', 'constructor', 'toString']) {
    await assert.rejects(reader.scan({ predicate: { column: 'id', op, value: 1 } }), /unsupported predicate/);
  }
  assert.deepEqual(await reader.scan({ predicate: { column: 'id', op: '=', value: '1' } }), []);
  assert.deepEqual(await reader.scan(), [{ id: 1 }]);
});

test('NaN rows are not incorrectly pruned by NOT IN zone maps', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'nan-membership.acf');
  await writeColumnFile(path, [{ name: 'value', type: 'float64' }], [{ value: 1 }, { value: NaN }]);
  const reader = await openColumnFile(path);
  t.after(() => reader.close());
  const result = await reader.scan({ predicate: { column: 'value', op: 'not in', value: [1] } });
  assert.equal(result.length, 1);
  assert.ok(Number.isNaN(result[0].value));
  assert.equal(reader.lastScanStats.rowGroupsSkipped, 0);
});

test('column reader rejects oversized metadata before reading its payload', async (t) => {
  const metadataLength = METADATA_LIMIT + 1;
  const metadataOffset = COLUMN_FILE_HEADER_SIZE;
  const footerOffset = metadataOffset + metadataLength;
  const fileSize = footerOffset + 32;
  const header = new Uint8Array(COLUMN_FILE_HEADER_SIZE);
  header.set([0x41, 0x47, 0x43, 0x46], 0);
  header[4] = 1;
  const headerView = new DataView(header.buffer);
  headerView.setUint16(6, COLUMN_FILE_HEADER_SIZE, true);
  headerView.setUint32(8, 1024, true);
  headerView.setUint32(12, 16_384, true);
  const footer = new Uint8Array(32);
  const footerView = new DataView(footer.buffer);
  footerView.setBigUint64(0, BigInt(metadataOffset), true);
  footerView.setUint32(8, metadataLength, true);
  footer.set([0x41, 0x47, 0x43, 0x46], 16);
  footer[20] = 1;
  footerView.setUint32(24, 32, true);
  footerView.setUint32(28, crc32c(footer.subarray(0, 28)), true);
  const positions = [];
  const file = {
    async stat() { return { size: fileSize }; },
    async read(output, offset, length, position) {
      positions.push(position);
      const source = position === 0 ? header : footer;
      const sourceOffset = position === 0 ? 0 : position - footerOffset;
      output.set(source.subarray(sourceOffset, sourceOffset + length), offset);
      return { bytesRead: length, buffer: output };
    },
    async close() {},
  };
  t.mock.method(fs, 'open', async () => file);
  await assert.rejects(openColumnFile('bounded-metadata.acf'), /64 MiB limit/);
  assert.deepEqual(positions, [0, footerOffset]);
});

test('means and streaming quantiles remain finite at opposite float64 extremes', () => {
  assert.equal(avg([Number.MAX_VALUE, Number.MAX_VALUE]), Number.MAX_VALUE);
  assert.equal(avg([Number.MAX_VALUE, -Number.MAX_VALUE]), 0);

  const repeated = new StreamingQuantileEstimator(2);
  repeated.addAll([Number.MAX_VALUE, Number.MAX_VALUE]);
  assert.equal(repeated.quantile(0.5), Number.MAX_VALUE);
  const opposite = new StreamingQuantileEstimator(2);
  opposite.addAll([Number.MAX_VALUE, -Number.MAX_VALUE]);
  assert.equal(opposite.quantile(0.5), 0);
  for (const q of [0, 0.25, 0.5, 0.75, 1]) {
    assert.ok(Number.isFinite(opposite.quantile(q)));
  }
});

test('downsampling preserves a finite average when the intermediate sum overflows', async (t) => {
  const directory = await temporaryDirectory(t);
  const db = await TSDB.open(directory, { syncOnWrite: false });
  t.after(() => db.close());
  await db.ingestBatch([
    { metric: 'cpu', labels: { host: 'a' }, timestamp: 1, value: Number.MAX_VALUE },
    { metric: 'cpu', labels: { host: 'a' }, timestamp: 2, value: Number.MAX_VALUE },
  ]);
  const block = await db.downsample({
    resolutionMs: 100, startTs: 0, endTs: 2, aggregations: ['avg'],
  });
  assert.deepEqual(block.allSeries()[0].samples, [sample(0, Number.MAX_VALUE)]);
  await db.close();
  const reopened = await TSDB.open(directory, { syncOnWrite: false });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.query([], 0, 0, { resolutionMs: 100 })[0].samples, [
    sample(0, Number.MAX_VALUE),
  ]);
});

test('Gorilla rejects an excessive declared sample count before checksum or input copying', () => {
  const bytes = GorillaChunkEncoder.encode([]).slice();
  const view = new DataView(bytes.buffer);
  view.setUint32(8, DECODED_VALUE_LIMIT + 1, false);
  view.setBigUint64(32, BigInt((DECODED_VALUE_LIMIT + 1) * 16), false);
  view.setUint32(bytes.length - 4, crc32c(bytes.subarray(0, -4)), false);
  assert.throws(() => new GorillaChunkDecoder(bytes), /decoded value limit/);
});

test('failed WAL recovery can be retried and concurrent opens share one lifecycle queue', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'retry.wal');
  await fs.writeFile(path, new Uint8Array(33));
  const wal = new TSDBWAL(path, { syncOnWrite: false, maxFileSize: 32 });
  t.after(() => wal.close().catch(() => undefined));
  await assert.rejects(wal.open(), /file size limit/);
  assert.notEqual(wal._handle, null);
  assert.equal(wal._opened, false);

  wal.maxFileSize = 64;
  await wal.open();
  assert.equal(wal._opened, true);
  assert.deepEqual(wal.records, []);
  assert.equal((await fs.stat(path)).size, 0);
  await wal.close();

  const opened = await Promise.all([wal.open(), wal.open(), wal.open()]);
  assert.ok(opened.every((result) => result === wal));
  await wal.append({ type: 'append', labels: {}, timestamp: 1, value: 1 });
  await wal.close();
  const recovered = new TSDBWAL(path, { syncOnWrite: false });
  await recovered.open();
  t.after(() => recovered.close());
  assert.equal(recovered.records.length, 1);
});

test('late WAL reset sync and close failures retain the truncating handle for retry', async (t) => {
  for (const failure of ['sync', 'close']) {
    const directory = await temporaryDirectory(t);
    const wal = new TSDBWAL(join(directory, 'head.wal'), { syncOnWrite: false });
    await wal.open();
    t.after(() => wal.close().catch(() => undefined));
    await wal.append({ type: 'append', labels: {}, timestamp: 1, value: 1 });
    const originalOpen = fs.open;
    let truncatingHandle;
    let targeted = false;
    const openMock = t.mock.method(fs, 'open', async (path, options) => {
      const handle = await originalOpen(path, options);
      if (path === wal.path && options === 'w' && !targeted) {
        targeted = true;
        truncatingHandle = handle;
        const original = handle[failure].bind(handle);
        let injected = false;
        t.mock.method(handle, failure, async () => {
          if (!injected) {
            injected = true;
            throw new Error(`injected truncating handle ${failure} failure`);
          }
          return original();
        });
      }
      return handle;
    });
    await assert.rejects(wal.reset(), new RegExp(`truncating handle ${failure}`));
    assert.equal(wal._handle, truncatingHandle);
    assert.equal(wal._opened, false);
    await assert.rejects(wal.append({ type: 'append', labels: {}, timestamp: 2, value: 2 }), /not open/);

    await wal.reset();
    assert.equal(wal._opened, true);
    assert.deepEqual(wal.records, []);
    await wal.append({ type: 'append', labels: {}, timestamp: 3, value: 3 });
    assert.equal(wal.records.length, 0);
    openMock.mock.restore();
    await wal.close();
  }
});

test('regular-expression safety rejects named as well as numeric backreferences', () => {
  const index = new InvertedIndex();
  index.getOrCreateSeries({ word: 'aa' });
  for (const pattern of ['(?<letter>a)\\k<letter>', '(a)\\1']) {
    assert.throws(
      () => index.findSeries([{ label: 'word', operator: '=~', value: pattern }]),
      /backreferences are not allowed/,
    );
  }
});

test('moving averages remain finite when running sums overflow or cancel', () => {
  const input = [
    sample(0, Number.MAX_VALUE),
    sample(1, Number.MAX_VALUE),
    sample(2, -Number.MAX_VALUE),
    sample(3, -Number.MAX_VALUE),
  ];
  const result = movingAverage(input, 2);
  assert.deepEqual(result, [
    sample(1, Number.MAX_VALUE),
    sample(2, 0),
    sample(3, -Number.MAX_VALUE),
  ]);
  assert.ok(result.every((entry) => Number.isFinite(entry.value)));
});

test('retention publishes removals only after directory sync and remains retryable', async (t) => {
  const directory = await temporaryDirectory(t);
  const db = await TSDB.open(directory, { syncOnWrite: false, retentionMs: 10 });
  t.after(() => db.close().catch(() => undefined));
  await db.ingest('cpu', { host: 'a' }, 1, 10);
  const parent = await db.flush();
  const originalOpen = fs.open;
  const openMock = t.mock.method(fs, 'open', async (path, options) => {
    const handle = await originalOpen(path, options);
    if (path === directory && options === 'r') {
      const sync = handle.sync.bind(handle);
      let injected = false;
      t.mock.method(handle, 'sync', async () => {
        if (!injected) {
          injected = true;
          throw new Error('injected retention directory sync failure');
        }
        return sync();
      });
    }
    return handle;
  });
  await assert.rejects(db.applyRetention(20), /retention directory sync failure/);
  assert.deepEqual(db.blocks, [parent]);
  assert.deepEqual(db.query([], 0, 10)[0].samples, [sample(1, 10)]);
  openMock.mock.restore();

  assert.deepEqual(await db.applyRetention(20), [parent.id]);
  assert.deepEqual(db.blocks, []);
  await db.close();
  const reopened = await TSDB.open(directory, { syncOnWrite: false, retentionMs: 10 });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.blocks, []);
  assert.deepEqual(reopened.query([], 0, 10), []);
});

test('extreme retention, compaction adjacency, and out-of-order bounds preserve edge samples', async (t) => {
  const directory = await temporaryDirectory(t);
  const db = await TSDB.open(join(directory, 'upper'), { syncOnWrite: false, retentionMs: 1 });
  t.after(() => db.close().catch(() => undefined));
  const maximum = Number.MAX_SAFE_INTEGER;
  const blocks = [];
  for (const timestamp of [maximum - 2, maximum - 1, maximum]) {
    await db.ingest('cpu', { host: 'a' }, timestamp, timestamp - maximum);
    blocks.push(await db.flush());
  }
  assert.deepEqual(await db.applyRetention(maximum), [blocks[0].id]);
  const replacements = await db.compact();
  assert.equal(replacements.length, 1);
  assert.deepEqual(replacements[0].allSeries()[0].samples, [
    sample(maximum - 1, -1), sample(maximum, 0),
  ]);
  await db.close();
  const reopened = await TSDB.open(join(directory, 'upper'), { syncOnWrite: false, retentionMs: 1 });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.query([], maximum - 2, maximum)[0].samples, [
    sample(maximum - 1, -1), sample(maximum, 0),
  ]);

  const lower = await TSDB.open(join(directory, 'lower'), {
    syncOnWrite: false, retentionMs: Number.MAX_SAFE_INTEGER - 1,
  });
  t.after(() => lower.close());
  const minimum = Number.MIN_SAFE_INTEGER;
  await lower.ingest('cpu', { host: 'a' }, minimum, 1);
  const expired = await lower.flush();
  await lower.ingest('cpu', { host: 'a' }, minimum + 1, 2);
  const retained = await lower.flush();
  assert.deepEqual(await lower.applyRetention(0), [expired.id]);
  assert.deepEqual(lower.blocks, [retained]);
  await lower.close();

  const head = new HeadBlock({
    outOfOrderWindowMs: Number.MAX_SAFE_INTEGER,
    blockDurationMs: Number.MAX_SAFE_INTEGER,
  });
  await head.append({}, 0, 1);
  await head.append({}, minimum, 2);
  await head.append({}, maximum, 3);
  await head.append({}, 0, 4);
  assert.deepEqual(head.seriesData()[0].samples, [
    sample(minimum, 2), sample(0, 4), sample(maximum, 3),
  ]);
});
