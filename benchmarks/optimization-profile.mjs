#!/usr/bin/env node

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { ColumnBatch, FilterOperator, HashAggregateOperator, VectorOperator } from '../src/query/executor.mjs';
import { RESPParser, encodeCommand } from '../src/server/resp-codec.mjs';
import { BloomFilter } from '../src/storage/bloom.mjs';
import { crc32c } from '../src/storage/crc32.mjs';
import { SkipList } from '../src/storage/skiplist.mjs';
import { BlockCache, SSTableBuilder, SSTableReader } from '../src/storage/sstable.mjs';
import { WALWriter, encodeBatch } from '../src/storage/wal.mjs';
import { BitReader, BitWriter } from '../src/tsdb/compression.mjs';

/** @param {string} name @param {() => unknown | Promise<unknown>} run */
function measure(name, run) {
  return [name, async () => {
    const started = performance.now();
    await run();
    return performance.now() - started;
  }];
}

const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-optimization-profile-'));
try {
  const results = {};
  const measurements = [
    measure('crc32c-64KiB-x512', () => {
      const bytes = new Uint8Array(64 * 1024).fill(0xa5);
      for (let index = 0; index < 512; index += 1) crc32c(bytes, index);
    }),
    measure('wal-encodeBatch-x20000', () => {
      const operations = [
        { type: 'put', key: Buffer.from('shared-prefix:key'), value: Buffer.alloc(64, 1) },
        { type: 'delete', key: Buffer.from('shared-prefix:old') },
      ];
      for (let index = 0; index < 20_000; index += 1) encodeBatch(index, operations);
    }),
    measure('skiplist-set-get-20000', () => {
      const list = new SkipList();
      for (let index = 0; index < 20_000; index += 1) list.set(index, index);
      for (let index = 0; index < 20_000; index += 1) list.get(index);
    }),
    measure('bloom-query-50000', () => {
      const filter = new BloomFilter(5000);
      for (let index = 0; index < 5000; index += 1) filter.add(`series:key:${index}`);
      for (let index = 0; index < 50_000; index += 1) filter.mightContain(`series:key:${index % 5000}`);
    }),
    measure('gorilla-bit-pack-100000', () => {
      const writer = new BitWriter(1);
      for (let index = 0; index < 100_000; index += 1) writer.writeBits(index & 0x1ffff, 17);
      const reader = new BitReader(writer.toBuffer(), writer.bitLength);
      for (let index = 0; index < 100_000; index += 1) reader.readBits(17);
    }),
    measure('selection-filter-200-batches', async () => {
      const rows = Array.from({ length: 1024 }, (_, index) => ({ c0: index }));
      const batch = new ColumnBatch(rows);
      const input = new VectorOperator();
      input.next = async () => batch;
      const operator = new FilterOperator(input, (row) => row.c0 % 3 === 0);
      for (let index = 0; index < 200; index += 1) {
        const selected = await operator.next();
        if (selected.size !== 342) throw new Error('unexpected selection size');
      }
    }),
    measure('hash-aggregate-20000-rows', async () => {
      const relation = {
        columns: [{ name: 'group', key: 'c0' }, { name: 'value', key: 'c1' }],
        rows: Array.from({ length: 20_000 }, (_, index) => ({ c0: index % 64, c1: index })),
      };
      await new HashAggregateOperator(relation, {
        groupBy: [(row) => row.c0],
        aggregates: [{ name: 'sum', args: [(row) => row.c1] }],
      }).collect();
    }),
    measure('resp-fragmented-5000-commands', () => {
      const pipeline = Buffer.concat(Array.from({ length: 5000 }, (_, index) => (
        encodeCommand(['SET', `key:${index}`, `value:${index}`])
      )));
      const parser = new RESPParser();
      let count = 0;
      for (let offset = 0; offset < pipeline.length; offset += 97) {
        count += parser.push(pipeline.subarray(offset, offset + 97)).length;
      }
      if (count !== 5000) throw new Error('unexpected RESP command count');
    }),
    measure('block-cache-100000-hits', () => {
      const cache = new BlockCache(6400);
      for (let index = 0; index < 64; index += 1) cache.set(index, Buffer.alloc(100));
      for (let index = 0; index < 100_000; index += 1) cache.get(index % 64);
    }),
  ];
  for (const [name, run] of measurements) results[name] = await run();

  const tablePath = join(directory, 'profile.sst');
  results['sstable-prefix-build-5000'] = await (async () => {
    const started = performance.now();
    const builder = new SSTableBuilder(tablePath, { blockSize: 512, compression: 'none' });
    for (let index = 0; index < 5000; index += 1) {
      builder.add(`organizations/aegis/shared-prefix/${String(index).padStart(8, '0')}`, `value:${index}`);
    }
    await builder.finish();
    return performance.now() - started;
  })();
  results['sstable-cached-read-5000'] = await (async () => {
    const reader = await SSTableReader.open(tablePath, { blockCache: new BlockCache(16 * 1024 * 1024) });
    try {
      const started = performance.now();
      for (let index = 0; index < 5000; index += 1) {
        await reader.get(`organizations/aegis/shared-prefix/${String(index).padStart(8, '0')}`);
      }
      return performance.now() - started;
    } finally {
      await reader.close();
    }
  })();
  results['wal-framing-2000-records'] = await (async () => {
    const writer = new WALWriter(join(directory, 'profile.wal'));
    await writer.open();
    try {
      const payload = Buffer.alloc(256, 3);
      const started = performance.now();
      for (let index = 0; index < 2000; index += 1) await writer.append(payload);
      return performance.now() - started;
    } finally {
      await writer.close();
    }
  })();

  for (const [name, milliseconds] of Object.entries(results)) {
    console.log(`${name}: ${milliseconds.toFixed(3)} ms`);
  }
} finally {
  await fs.rm(directory, { recursive: true, force: true });
}
