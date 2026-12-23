import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PersistentBlock } from '../src/tsdb/block.mjs';
import { GorillaChunkDecoder } from '../src/tsdb/compression.mjs';
import { canonicalSeriesKey } from '../src/tsdb/index.mjs';
import { HeadBlock, TSDB, open } from '../src/tsdb/tsdb.mjs';

/** @param {import('node:test').TestContext} t @returns {Promise<string>} */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-tsdb-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {Array<{ labels: Record<string, string>, samples: Array<{ timestamp: number, value: number }> }>} results */
function flatten(results) {
  return results.map((series) => ({
    labels: series.labels,
    samples: series.samples.map((sample) => [sample.timestamp, sample.value]),
  }));
}

/** @param {Iterable<{ labels: Record<string, string>, timestamp: number, value: number }>} records */
function oracle(records) {
  const series = new Map();
  for (const record of records) {
    const key = canonicalSeriesKey(record.labels);
    let target = series.get(key);
    if (target === undefined) {
      target = { labels: { ...record.labels }, samples: new Map() };
      series.set(key, target);
    }
    target.samples.set(record.timestamp, [record.timestamp, record.value]);
  }
  return Array.from(series.values(), (entry) => ({
    labels: entry.labels,
    samples: Array.from(entry.samples.values()).sort((left, right) => left[0] - right[0]),
  })).sort((left, right) => canonicalSeriesKey(left.labels).localeCompare(canonicalSeriesKey(right.labels)));
}

/** @param {number[]} values @returns {number} */
function sum(values) { return values.reduce((total, value) => total + value, 0); }

test('HeadBlock accepts out-of-order samples, keeps last duplicates, and queries ranges and instants', async () => {
  const head = new HeadBlock({ outOfOrderWindowMs: 1000, blockDurationMs: 10_000, maxSamples: 100 });
  await head.append({ __name__: 'cpu', host: 'a' }, 2000, 2);
  await head.append({ host: 'a', __name__: 'cpu' }, 1000, 1);
  await head.append({ __name__: 'cpu', host: 'a' }, 1500, 1.5);
  await head.append({ __name__: 'cpu', host: 'a' }, 1500, 15);
  await head.appendBatch([
    { labels: { __name__: 'cpu', host: 'b' }, timestamp: 1800, value: 8 },
    { labels: { __name__: 'cpu', host: 'b' }, timestamp: 1200, value: 4 },
  ]);

  assert.equal(head.numSeries, 2);
  assert.equal(head.numSamples, 5);
  assert.equal(head.minTime, 1000);
  assert.equal(head.maxTime, 2000);
  assert.deepEqual(
    head.queryRange([{ label: 'host', operator: '=', value: 'a' }], 1000, 2000)[0].samples,
    [
      { timestamp: 1000, value: 1 },
      { timestamp: 1500, value: 15 },
      { timestamp: 2000, value: 2 },
    ],
  );
  assert.deepEqual(head.queryInstant([], 1700, 500), [
    { labels: { __name__: 'cpu', host: 'a' }, samples: [{ timestamp: 1500, value: 15 }] },
    { labels: { __name__: 'cpu', host: 'b' }, samples: [{ timestamp: 1200, value: 4 }] },
  ]);
  assert.deepEqual(head.queryInstant([], 5000, 100), []);
  const activeChunk = head._series.get(canonicalSeriesKey({ __name__: 'cpu', host: 'a' })).encoder.snapshot();
  assert.deepEqual(new GorillaChunkDecoder(activeChunk).decode(), [
    { timestamp: 1000, value: 1 },
    { timestamp: 1500, value: 15 },
    { timestamp: 2000, value: 2 },
  ]);
  assert.throws(() => head.append({ __name__: 'cpu' }, 500, 1), /out-of-order/);
  assert.equal(head.numSamples, 5);
  head.clear();
  assert.equal(head.numSamples, 0);
  assert.equal(head.numSeries, 0);
  assert.equal(head.minTime, null);
});

test('20,100 ingests across 200 series survive automatic flushes and reopen exactly', async (t) => {
  const directory = await temporaryDirectory(t);
  const options = {
    blockDurationMs: 1_000_000,
    outOfOrderWindowMs: 1_000_000,
    maxHeadSamples: 4096,
  };
  const db = await open(directory, options);
  const records = [];
  for (let series = 0; series < 200; series += 1) {
    for (let index = 0; index < 100; index += 1) {
      records.push({
        metric: series % 2 === 0 ? 'cpu' : 'memory',
        labels: { host: `host-${series}`, zone: String(series % 5) },
        timestamp: 10_000 + index * 100,
        value: series * 1000 + index * 0.25,
      });
    }
  }
  for (let index = 0; index < 100; index += 1) {
    records.push({ ...records[index * 100], value: -index });
  }
  for (let index = records.length - 1; index > 0; index -= 1) {
    const other = (index * 1664525 + 1013904223) >>> 0;
    const swap = other % (index + 1);
    [records[index], records[swap]] = [records[swap], records[index]];
  }
  const expected = oracle(records.map((record) => ({
    labels: { ...record.labels, __name__: record.metric },
    timestamp: record.timestamp,
    value: record.value,
  })));
  for (let offset = 0; offset < records.length; offset += 2500) {
    assert.equal(await db.ingestBatch(records.slice(offset, offset + 2500)), Math.min(2500, records.length - offset));
  }
  await db.flush();
  assert.equal(db.stats().seriesCount, 200);
  assert.equal(db.stats().numSamples, 20_000);
  assert.deepEqual(flatten(db.query([], 0, 20_000)), expected);
  await db.close();

  const recovered = await TSDB.open(directory, options);
  assert.deepEqual(flatten(recovered.query([], 0, 20_000)), expected);
  const cpu = recovered.query([
    { label: '__name__', operator: '=', value: 'cpu' },
    { label: 'zone', operator: '=~', value: '[024]' },
  ], 10_500, 11_000);
  assert.equal(cpu.length, 60);
  assert.ok(cpu.every((series) => series.samples.length === 6));
  await recovered.close();
});

test('persistent blocks contain immutable metadata, packed chunks, and a checksummed inverted index', async (t) => {
  const directory = await temporaryDirectory(t);
  const block = await PersistentBlock.create(directory, [
    { labels: { __name__: 'cpu', host: 'b' }, samples: [{ timestamp: 20, value: 2 }, { timestamp: 10, value: 1 }] },
    { labels: { __name__: 'cpu', host: 'a' }, samples: [{ timestamp: 15, value: 5 }] },
  ], { id: 'test-block-1', createdAt: 1234, parents: ['parent-a'] });
  assert.deepEqual(block.toJSON(), {
    id: 'test-block-1',
    minTime: 10,
    maxTime: 20,
    numSeries: 2,
    numSamples: 3,
    compactionLevel: 0,
    resolutionMs: 0,
    createdAt: 1234,
    parents: ['parent-a'],
  });
  assert.deepEqual((await fs.readdir(join(directory, 'block-test-block-1'))).sort(), ['chunks.bin', 'index.bin', 'meta.json']);
  assert.equal(block.queryRange([{ label: 'host', operator: '!=', value: 'a' }], 0, 100)[0].samples.length, 2);
  const loaded = await PersistentBlock.open(block.directory);
  assert.deepEqual(flatten(loaded.queryRange([], 0, 100)), flatten(block.queryRange([], 0, 100)));
  const originalIndex = await fs.readFile(join(block.directory, 'index.bin'));
  const corruptIndex = originalIndex.slice();
  corruptIndex[corruptIndex.length - 1] ^= 1;
  await fs.writeFile(join(block.directory, 'index.bin'), corruptIndex);
  await assert.rejects(PersistentBlock.open(block.directory), /checksum/i);
  await fs.writeFile(join(block.directory, 'index.bin'), originalIndex);
  const chunks = await fs.readFile(join(block.directory, 'chunks.bin'));
  chunks[chunks.length - 1] ^= 1;
  await fs.writeFile(join(block.directory, 'chunks.bin'), chunks);
  await assert.rejects(PersistentBlock.open(block.directory), /checksum/i);
});

test('multi-block compaction merges overlaps keep-last and purges deleted series and ranges', async (t) => {
  const directory = await temporaryDirectory(t);
  const db = await open(directory, { maxHeadSamples: 1000, blockDurationMs: 100 });
  await db.ingestBatch([
    { metric: 'cpu', labels: { host: 'a' }, ts: 0, value: 0 },
    { metric: 'cpu', labels: { host: 'a' }, ts: 10, value: 10 },
    { metric: 'cpu', labels: { host: 'a' }, ts: 20, value: 20 },
    { metric: 'cpu', labels: { host: 'delete' }, ts: 10, value: 99 },
  ]);
  await db.flush();
  await db.ingestBatch([
    { metric: 'cpu', labels: { host: 'a' }, ts: 20, value: 200 },
    { metric: 'cpu', labels: { host: 'a' }, ts: 30, value: 30 },
  ]);
  await db.flush();
  await db.ingest('cpu', { host: 'a' }, 40, 40);
  await db.flush();
  assert.equal(db.blocks.length, 3);

  assert.equal(await db.deleteSeries([{ label: 'host', operator: '=', value: 'delete' }], 0, 100), 1);
  assert.equal(await db.deleteSeries([{ label: 'host', operator: '=', value: 'a' }], 5, 15), 1);
  const replacements = await db.compact();
  assert.equal(replacements.length, 1);
  assert.equal(replacements[0].compactionLevel, 1);
  assert.equal(replacements[0].parents.length, 3);
  assert.equal(db.blocks.length, 1);
  assert.equal(db.blocks[0].numSamples, 4);
  assert.deepEqual(flatten(db.query([], 0, 100)), [{
    labels: { __name__: 'cpu', host: 'a' },
    samples: [[0, 0], [20, 200], [30, 30], [40, 40]],
  }]);
  await db.close();
  const recovered = await open(directory, { maxHeadSamples: 1000, blockDurationMs: 100 });
  assert.deepEqual(flatten(recovered.query([], 0, 100)), [{
    labels: { __name__: 'cpu', host: 'a' },
    samples: [[0, 0], [20, 200], [30, 30], [40, 40]],
  }]);
  await recovered.close();
});

test('tombstone GC preserves newest-write precedence across block levels and reopen', async (t) => {
  const directory = await temporaryDirectory(t);
  let db = await open(directory, { maxHeadSamples: 100, blockDurationMs: 100, syncOnWrite: false });
  t.after(() => db.close().catch(() => undefined));
  await db.ingest('cpu', { host: 'a' }, 20, 20);
  await db.ingest('cpu', { host: 'a' }, 30, 30);
  await db.flush();
  await db.ingest('cpu', { host: 'a' }, 30, 300);
  await db.flush();
  await db.compact();
  await db.ingest('cpu', { host: 'a' }, 30, 3000);
  await db.flush();
  await db.deleteSeries([{ label: 'host', operator: '=', value: 'a' }], 20, 20);

  await db.compact();
  assert.deepEqual(flatten(db.query([], 30, 30)), [{
    labels: { __name__: 'cpu', host: 'a' }, samples: [[30, 3000]],
  }]);
  assert.ok(db.blocks[0].createdAt <= db.blocks[1].createdAt);
  await db.close();

  db = await open(directory, { maxHeadSamples: 100, blockDurationMs: 100, syncOnWrite: false });
  assert.deepEqual(flatten(db.query([], 30, 30)), [{
    labels: { __name__: 'cpu', host: 'a' }, samples: [[30, 3000]],
  }]);
});

test('compaction collects tombstones even when only one persistent block exists', async (t) => {
  const directory = await temporaryDirectory(t);
  const db = await open(directory);
  await db.ingestBatch([
    { metric: 'disk', labels: { host: 'a' }, ts: 1, value: 1 },
    { metric: 'disk', labels: { host: 'a' }, ts: 2, value: 2 },
    { metric: 'disk', labels: { host: 'b' }, ts: 1, value: 3 },
  ]);
  await db.flush();
  await db.deleteSeries([], 0, 10);
  const replacements = await db.compact();
  assert.deepEqual(replacements, []);
  assert.equal(db.blocks.length, 0);
  assert.deepEqual(db.query([], 0, 10), []);
  assert.equal(db.stats().seriesCount, 0);
  assert.equal(db.stats().numSamples, 0);
  await db.close();
});

test('range tombstones survive reopen before physical garbage collection', async (t) => {
  const directory = await temporaryDirectory(t);
  const db = await open(directory);
  await db.ingestBatch(Array.from({ length: 5 }, (_, index) => ({
    metric: 'requests', labels: { host: 'a' }, ts: index, value: index,
  })));
  await db.flush();
  assert.equal(await db.deleteSeries([], 1, 3), 1);
  assert.equal(db.stats().seriesCount, 1);
  assert.equal(db.stats().numSamples, 2);
  await db.close();
  const recovered = await open(directory);
  assert.deepEqual(flatten(recovered.query([], 0, 4))[0].samples, [[0, 0], [4, 4]]);
  assert.equal(recovered.stats().tombstones, 1);
  await recovered.close();
});

test('retention expires only old blocks and supports resolution-specific tiers', async (t) => {
  const directory = await temporaryDirectory(t);
  const options = { retentionMs: 100, retentionTiers: [{ resolutionMs: 1000, retentionMs: 5000 }] };
  const db = await open(directory, options);
  await db.ingest('cpu', { host: 'old' }, 10, 1);
  await db.flush();
  await db.ingest('cpu', { host: 'new' }, 1000, 2);
  await db.flush();
  await db.downsample({ resolutionMs: 1000, startTs: 0, endTs: 1000, aggregations: ['avg'] });
  assert.deepEqual(await db.applyRetention(110), []);
  assert.equal(db.blocks.length, 3);
  const expired = await db.applyRetention(200);
  assert.equal(expired.length, 1);
  assert.equal(db.blocks.length, 2);
  assert.deepEqual(db.query([], 0, 2000).map((series) => series.labels.host), ['new']);
  assert.equal(db.query([], 0, 2000, { resolutionMs: 1000 }).length, 2);
  await db.close();
  const recovered = await open(directory, options);
  assert.equal(recovered.blocks.length, 2);
  assert.deepEqual(recovered.query([], 0, 2000).map((series) => series.labels.host), ['new']);
  await recovered.close();
});

test('downsampling computes exact avg, min, max, sum, and count rollups and reloads them', async (t) => {
  const directory = await temporaryDirectory(t);
  const db = await open(directory);
  const valuesA = [1, 3, 5, 7, 9, 11];
  const valuesB = [2, 4, 6, 8, 10, 12];
  const timestamps = [0, 1000, 59_999, 60_000, 61_000, 119_999];
  const records = [];
  for (const [host, values] of [['a', valuesA], ['b', valuesB]]) {
    timestamps.forEach((timestamp, index) => records.push({
      metric: 'temperature', labels: { host }, timestamp, value: values[index],
    }));
  }
  await db.ingestBatch(records);
  await db.flush();
  const rollup = await db.downsample({ resolutionMs: 60_000, startTs: 0, endTs: 119_999 });
  assert.equal(rollup.resolutionMs, 60_000);
  assert.equal(rollup.numSeries, 10);
  assert.equal(rollup.numSamples, 20);
  for (const [host, values] of [['a', valuesA], ['b', valuesB]]) {
    const result = db.query([{ label: 'host', operator: '=', value: host }], 0, 119_999, { resolutionMs: 60_000 });
    assert.equal(result.length, 5);
    for (const series of result) {
      const first = values.slice(0, 3);
      const second = values.slice(3);
      const expected = series.labels.__rollup__ === 'avg' ? [sum(first) / 3, sum(second) / 3]
        : series.labels.__rollup__ === 'min' ? [Math.min(...first), Math.min(...second)]
          : series.labels.__rollup__ === 'max' ? [Math.max(...first), Math.max(...second)]
            : series.labels.__rollup__ === 'sum' ? [sum(first), sum(second)] : [3, 3];
      assert.deepEqual(series.samples.map((sample) => [sample.timestamp, sample.value]), [[0, expected[0]], [60_000, expected[1]]]);
    }
  }
  assert.equal(db.query([], 0, 119_999).length, 2);
  await db.close();
  const recovered = await open(directory);
  const count = recovered.query([{ label: '__rollup__', operator: '=', value: 'count' }], 0, 119_999, { resolutionMs: 60_000 });
  assert.equal(count.length, 2);
  assert.ok(count.every((series) => series.samples.every((sample) => sample.value === 3)));
  await recovered.close();
});

test('an unclosed head replays complete WAL records with duplicate keep-last semantics', async (t) => {
  const directory = await temporaryDirectory(t);
  const crashed = await open(directory, { maxHeadSamples: 1000, blockDurationMs: 100_000, syncOnWrite: true });
  await crashed.ingestBatch([
    { metric: 'cpu', labels: { host: 'a' }, ts: 20, value: 2 },
    { metric: 'cpu', labels: { host: 'a' }, ts: 10, value: 1 },
    { metric: 'cpu', labels: { host: 'a' }, ts: 20, value: 22 },
    { metric: 'cpu', labels: { host: 'b' }, ts: 15, value: 5 },
  ]);
  const recovered = await open(directory, { maxHeadSamples: 1000, blockDurationMs: 100_000 });
  assert.equal(recovered.stats().walRecoveredRecords, 4);
  assert.equal(recovered.stats().headSamples, 3);
  assert.deepEqual(flatten(recovered.query([], 0, 100)), [
    { labels: { __name__: 'cpu', host: 'a' }, samples: [[10, 1], [20, 22]] },
    { labels: { __name__: 'cpu', host: 'b' }, samples: [[15, 5]] },
  ]);
  await recovered.close();
  await crashed.close();
});

test('WAL recovery discards a torn or corrupt suffix and can continue writing', async (t) => {
  const directory = await temporaryDirectory(t);
  const db = await open(directory, { maxHeadSamples: 1000 });
  await db.ingest('cpu', { host: 'a' }, 1, 10);
  await db.close();
  await fs.appendFile(join(directory, 'head.wal'), Uint8Array.of(0, 0, 0, 20, 1, 2, 3));
  const recovered = await open(directory, { maxHeadSamples: 1000 });
  assert.ok(recovered.stats().walDiscardedBytes > 0);
  assert.deepEqual(flatten(recovered.query([], 0, 10))[0].samples, [[1, 10]]);
  await recovered.ingest('cpu', { host: 'a' }, 2, 20);
  await recovered.close();
  const again = await open(directory, { maxHeadSamples: 1000 });
  assert.deepEqual(flatten(again.query([], 0, 10))[0].samples, [[1, 10], [2, 20]]);
  await again.close();
});

test('queryLatest honors timestamp, lookback, matchers, and resolution', async (t) => {
  const directory = await temporaryDirectory(t);
  const db = await open(directory, { lookbackMs: 100 });
  await db.ingestBatch([
    { metric: 'cpu', labels: { host: 'a' }, ts: 10, value: 1 },
    { metric: 'cpu', labels: { host: 'a' }, ts: 90, value: 2 },
    { metric: 'cpu', labels: { host: 'b' }, ts: 80, value: 3 },
  ]);
  assert.deepEqual(db.queryLatest([{ label: 'host', operator: '=', value: 'a' }], { ts: 100 }), [{
    labels: { __name__: 'cpu', host: 'a' }, samples: [{ timestamp: 90, value: 2 }],
  }]);
  assert.deepEqual(db.queryLatest([], { ts: 100, lookbackMs: 10 }), [{
    labels: { __name__: 'cpu', host: 'a' }, samples: [{ timestamp: 90, value: 2 }],
  }]);
  await db.flush();
  await db.downsample({ resolutionMs: 1000, startTs: 0, endTs: 100, aggregations: ['sum'] });
  assert.equal(db.queryLatest([], { ts: 1000, lookbackMs: 1000, resolutionMs: 1000 }).length, 2);
  await db.close();
});

test('queryLatest uses bounded instant lookup instead of materializing full ranges', async (t) => {
  const directory = await temporaryDirectory(t);
  const db = await open(directory, { lookbackMs: 1000, syncOnWrite: false });
  t.after(() => db.close());
  await db.ingestBatch([
    { metric: 'cpu', labels: { host: 'a' }, timestamp: 3000, value: 3 },
    { metric: 'cpu', labels: { host: 'a' }, timestamp: 1000, value: 1 },
    { metric: 'cpu', labels: { host: 'a' }, timestamp: 2000, value: 2 },
    { metric: 'cpu', labels: { host: 'a' }, timestamp: 2000, value: 20 },
  ]);
  const unexpectedRange = () => { throw new Error('full range materialization was used'); };
  const headRange = db.head.queryRange;
  db.head.queryRange = unexpectedRange;
  assert.deepEqual(db.queryLatest([], { ts: 2500, lookbackMs: 1000 }), [{
    labels: { __name__: 'cpu', host: 'a' },
    samples: [{ timestamp: 2000, value: 20 }],
  }]);
  db.head.queryRange = headRange;
  await db.flush();
  assert.equal(db.blocks.length, 1);
  db.blocks[0].queryRange = unexpectedRange;
  assert.deepEqual(db.queryLatest([], { ts: 2500, lookbackMs: 1000 }), [{
    labels: { __name__: 'cpu', host: 'a' },
    samples: [{ timestamp: 2000, value: 20 }],
  }]);
  await db.deleteSeries([], 2000, 2000);
  assert.deepEqual(db.queryLatest([], { ts: 2500, lookbackMs: 2000 }), [{
    labels: { __name__: 'cpu', host: 'a' },
    samples: [{ timestamp: 1000, value: 1 }],
  }]);
});

test('facade validates operations, flushes on duration span, and closes idempotently', async (t) => {
  const directory = await temporaryDirectory(t);
  const db = await open(directory, { blockDurationMs: 100, maxHeadSamples: 1000 });
  await db.ingest('cpu', {}, 0, 1);
  assert.equal(db.blocks.length, 0);
  await db.ingest('cpu', {}, 100, 2);
  assert.equal(db.blocks.length, 1);
  assert.deepEqual(db.query([], 1000, 0), []);
  await assert.rejects(db.ingest('', {}, 1, 1), /metric/);
  await assert.rejects(db.ingest('cpu', {}, 1, Number.NaN), /finite/);
  await assert.rejects(db.deleteSeries([], 2, 1), /startTs/);
  assert.equal(await db.deleteSeries([{ label: 'missing', operator: '=', value: 'x' }], 0, 1), 0);
  await db.close();
  await db.close();
  assert.throws(() => db.query([], 0, 1), /closed/);
  await assert.rejects(db.ingest('cpu', {}, 1, 1), /closed/);
});
