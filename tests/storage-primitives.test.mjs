import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';

import {
  crc32,
  crc32c,
  createCrc32cHasher,
  maskCrc,
  unmaskCrc,
} from '../src/storage/crc32.mjs';
import { SkipList } from '../src/storage/skiplist.mjs';
import { BloomFilter } from '../src/storage/bloom.mjs';

/** @param {number} seed @returns {() => number} */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

test('CRC32 and CRC32C match standard vectors and accept supported inputs', () => {
  assert.equal(crc32('123456789'), 0xcbf43926);
  assert.equal(crc32c('123456789'), 0xe3069283);
  assert.equal(crc32(''), 0);
  assert.equal(crc32c(''), 0);
  assert.equal(crc32(new Uint8Array()), 0);
  assert.equal(crc32c(Buffer.alloc(0)), 0);

  const bytes = new TextEncoder().encode('123456789');
  assert.equal(crc32(bytes), 0xcbf43926);
  assert.equal(crc32c(Buffer.from(bytes)), 0xe3069283);
  assert.equal(crc32('😀'), crc32(new TextEncoder().encode('😀')));
  assert.equal(crc32c('你好'), crc32c(new TextEncoder().encode('你好')));
});

test('CRC seeded and incremental hashing equal one-shot hashing', () => {
  const ieeePrefix = crc32('123');
  const castagnoliPrefix = crc32c('123');
  assert.equal(crc32('456789', ieeePrefix), crc32('123456789'));
  assert.equal(crc32c('456789', castagnoliPrefix), crc32c('123456789'));

  const hasher = createCrc32cHasher();
  assert.equal(hasher.digest(), 0);
  assert.equal(hasher.update('123'), hasher);
  hasher.update(Buffer.from('456')).update(new Uint8Array([0x37, 0x38, 0x39]));
  assert.equal(hasher.digest(), 0xe3069283);
  assert.equal(hasher.digest(), 0xe3069283);
  assert.equal(hasher.reset(), hasher);
  assert.equal(hasher.digest(), 0);
  hasher.update('123456789');
  assert.equal(hasher.digest(), 0xe3069283);
});

test('CRC mask and unmask roundtrip unsigned 32-bit values', () => {
  const values = [0, 1, 0xffffffff, 0xcbf43926, 0xe3069283, 0x80000000];
  for (const value of values) {
    const masked = maskCrc(value);
    assert.equal(Number.isInteger(masked), true);
    assert.equal(masked >= 0 && masked <= 0xffffffff, true);
    assert.equal(unmaskCrc(masked), value);
  }
  assert.equal(maskCrc(0), 0xa282ead8);
});

test('CRC APIs reject invalid input and seeds', () => {
  for (const invalid of [null, undefined, 42, {}, new ArrayBuffer(8)]) {
    assert.throws(() => crc32(invalid), TypeError);
    assert.throws(() => crc32c(invalid), TypeError);
  }
  for (const invalid of [-1, 0x100000000, 1.5, Number.NaN, '0']) {
    assert.throws(() => crc32('', invalid), RangeError);
    assert.throws(() => crc32c('', invalid), RangeError);
    assert.throws(() => maskCrc(invalid), RangeError);
    assert.throws(() => unmaskCrc(invalid), RangeError);
  }
  assert.throws(() => createCrc32cHasher().update(null), TypeError);
});

test('SkipList maintains ordering and all collection iterators', () => {
  const list = new SkipList({ random: mulberry32(1) });
  for (const key of [5, 1, 4, 2, 3]) {
    assert.equal(list.set(key, `value-${key}`), list);
  }

  assert.equal(list.size, 5);
  assert.deepEqual([...list.keys()], [1, 2, 3, 4, 5]);
  assert.deepEqual([...list.values()], ['value-1', 'value-2', 'value-3', 'value-4', 'value-5']);
  assert.deepEqual([...list.entries()], [1, 2, 3, 4, 5].map((key) => [key, `value-${key}`]));
  assert.deepEqual([...list], [...list.entries()]);
  assert.deepEqual(list.min(), [1, 'value-1']);
  assert.deepEqual(list.max(), [5, 'value-5']);
});

test('SkipList overwrite, delete, clear, and byteSize accounting are consistent', () => {
  const list = new SkipList({ random: mulberry32(2) });
  assert.equal(list.byteSize, 0);
  list.set('key', 'short');
  const initialSize = list.byteSize;
  assert.ok(initialSize > 0);

  list.set('key', 'a considerably longer value');
  assert.equal(list.size, 1);
  assert.equal(list.get('key'), 'a considerably longer value');
  assert.ok(list.byteSize > initialSize);
  assert.deepEqual([...list.keys()], ['key']);

  const largerSize = list.byteSize;
  list.set('key', 'tiny');
  assert.ok(list.byteSize < largerSize);
  assert.equal(list.has('key'), true);
  assert.equal(list.has('missing'), false);
  assert.equal(list.get('missing'), undefined);
  assert.equal(list.delete('missing'), false);
  assert.equal(list.delete('key'), true);
  assert.equal(list.delete('key'), false);
  assert.equal(list.size, 0);
  assert.equal(list.byteSize, 0);
  assert.equal(list.min(), undefined);
  assert.equal(list.max(), undefined);
  assert.equal(list.seek('key'), undefined);

  list.set(1, 'one').set(2, 'two');
  list.clear();
  assert.equal(list.size, 0);
  assert.equal(list.byteSize, 0);
  assert.deepEqual([...list], []);
});

test('SkipList seek handles exact, missing, and boundary keys', () => {
  const list = new SkipList({ random: mulberry32(3) });
  for (const key of [10, 20, 30]) {
    list.set(key, key * 10);
  }

  assert.deepEqual(list.seek(0), [10, 100]);
  assert.deepEqual(list.seek(10), [10, 100]);
  assert.deepEqual(list.seek(11), [20, 200]);
  assert.deepEqual(list.seek(30), [30, 300]);
  assert.equal(list.seek(31), undefined);

  list.set(20, 999);
  assert.deepEqual(list.seek(20), [20, 999]);
  list.delete(20);
  assert.deepEqual(list.seek(20), [30, 300]);
});

test('SkipList range scans honor both inclusivity options and open bounds', () => {
  const list = new SkipList({ random: mulberry32(4) });
  for (const key of [1, 2, 3, 4, 5]) {
    list.set(key, key);
  }
  const keys = (start, end, options) => [...list.range(start, end, options)].map(([key]) => key);

  assert.deepEqual(keys(2, 4), [2, 3]);
  assert.deepEqual(keys(2, 4, { inclusiveStart: false }), [3]);
  assert.deepEqual(keys(2, 4, { inclusiveEnd: true }), [2, 3, 4]);
  assert.deepEqual(keys(2, 4, { inclusiveStart: false, inclusiveEnd: true }), [3, 4]);
  assert.deepEqual(keys(3, 3, { inclusiveEnd: true }), [3]);
  assert.deepEqual(keys(3, 3), []);
  assert.deepEqual(keys(4, 2), []);
  assert.deepEqual(keys(undefined, 3), [1, 2]);
  assert.deepEqual(keys(3, undefined), [3, 4, 5]);
  assert.deepEqual(keys(undefined, undefined), [1, 2, 3, 4, 5]);
  assert.deepEqual(keys(0, 10), [1, 2, 3, 4, 5]);
});

test('SkipList supports custom comparator order', () => {
  const descending = new SkipList({
    comparator: (left, right) => right - left,
    random: mulberry32(5),
  });
  for (const key of [0, 4, 2, 9, 1, 3]) {
    descending.set(key, `v${key}`);
  }

  assert.deepEqual([...descending.keys()], [9, 4, 3, 2, 1, 0]);
  assert.deepEqual(descending.min(), [9, 'v9']);
  assert.deepEqual(descending.max(), [0, 'v0']);
  assert.deepEqual(descending.seek(3), [3, 'v3']);
  assert.deepEqual(
    [...descending.range(4, 1, { inclusiveEnd: true })].map(([key]) => key),
    [4, 3, 2, 1],
  );
});

test('SkipList compares Buffer and Uint8Array keys lexicographically', () => {
  const list = new SkipList({ random: mulberry32(6) });
  list.set(Buffer.from([1]), 'one');
  list.set(Buffer.from([0, 2]), 'zero-two');
  list.set(Buffer.from([0, 1, 255]), 'zero-one-long');
  list.set(Buffer.from([0, 1]), 'zero-one');

  assert.deepEqual(
    [...list.keys()].map((key) => Buffer.from(key).toString('hex')),
    ['0001', '0001ff', '0002', '01'],
  );
  assert.equal(list.get(new Uint8Array([0, 1, 255])), 'zero-one-long');
  assert.equal(list.has(Buffer.from([0, 2])), true);

  list.set(new Uint8Array([0, 1]), 'overwritten');
  assert.equal(list.size, 4);
  assert.equal(list.get(Buffer.from([0, 1])), 'overwritten');
  assert.equal(list.delete(new Uint8Array([0, 1, 255])), true);
  assert.equal(list.size, 3);
});

test('SkipList seeded random source produces deterministic structure accounting', () => {
  const left = new SkipList({ maxLevel: 8, random: mulberry32(1234) });
  const right = new SkipList({ maxLevel: 8, random: mulberry32(1234) });
  for (let key = 0; key < 100; key += 1) {
    left.set(key, `value-${key}`);
    right.set(key, `value-${key}`);
  }
  assert.deepEqual([...left], [...right]);
  assert.equal(left.byteSize, right.byteSize);
});

test('SkipList differential test matches a sorted Map over 6,000 operations', () => {
  const random = mulberry32(0xdecafbad);
  const list = new SkipList({ random: mulberry32(0x12345678) });
  const model = new Map();
  const sortedEntries = () => [...model.entries()].sort(([left], [right]) => left - right);

  for (let step = 0; step < 6000; step += 1) {
    const key = Math.floor(random() * 200);
    const operation = random();
    if (operation < 0.45) {
      const value = step * 17;
      list.set(key, value);
      model.set(key, value);
    } else if (operation < 0.7) {
      assert.equal(list.delete(key), model.delete(key));
    } else if (operation < 0.84) {
      assert.equal(list.has(key), model.has(key));
      assert.equal(list.get(key), model.get(key));
    } else if (operation < 0.93) {
      const expected = sortedEntries().find(([entryKey]) => entryKey >= key);
      assert.deepEqual(list.seek(key), expected);
    } else {
      const first = Math.floor(random() * 200);
      const second = Math.floor(random() * 200);
      const start = Math.min(first, second);
      const end = Math.max(first, second);
      const inclusiveStart = random() < 0.5;
      const inclusiveEnd = random() < 0.5;
      const expected = sortedEntries().filter(([entryKey]) => (
        (inclusiveStart ? entryKey >= start : entryKey > start)
        && (inclusiveEnd ? entryKey <= end : entryKey < end)
      ));
      assert.deepEqual(
        [...list.range(start, end, { inclusiveStart, inclusiveEnd })],
        expected,
      );
    }

    assert.equal(list.size, model.size);
    if (step % 250 === 0) {
      assert.deepEqual([...list], sortedEntries());
    }
  }

  const expected = sortedEntries();
  assert.deepEqual([...list], expected);
  assert.deepEqual(list.min(), expected[0]);
  assert.deepEqual(list.max(), expected.at(-1));
});

test('SkipList validates configuration and range options', () => {
  assert.throws(() => new SkipList(null), TypeError);
  assert.throws(() => new SkipList({ maxLevel: 0 }), RangeError);
  assert.throws(() => new SkipList({ maxLevel: 1.5 }), RangeError);
  assert.throws(() => new SkipList({ probability: 0 }), RangeError);
  assert.throws(() => new SkipList({ probability: 1 }), RangeError);
  assert.throws(() => new SkipList({ comparator: true }), TypeError);
  assert.throws(() => new SkipList({ random: 1 }), TypeError);
  assert.throws(
    () => new SkipList({ maxLevel: 2, random: () => 1 }).set('key', 'value'),
    RangeError,
  );

  const list = new SkipList();
  assert.throws(() => list.range(1, 2, null), TypeError);
  assert.throws(() => list.range(1, 2, { inclusiveStart: 'yes' }), TypeError);
  assert.throws(() => list.set(Number.NaN, 'bad').set(1, 'one'), TypeError);
});

test('BloomFilter computes optimal sizing and reports fill estimates', () => {
  const filter = new BloomFilter(1000, 0.01);
  const expectedBits = Math.ceil(-1000 * Math.log(0.01) / (Math.LN2 ** 2));
  assert.equal(filter.bitCount, expectedBits);
  assert.equal(filter.hashCount, Math.max(1, Math.round(expectedBits / 1000 * Math.LN2)));
  assert.equal(filter.expectedItems, 1000);
  assert.equal(filter.falsePositiveRate, 0.01);
  assert.equal(filter.estimatedFillRatio(), 0);
  assert.equal(filter.estimatedFalsePositiveRate(), 0);

  filter.add('one');
  assert.ok(filter.estimatedFillRatio() > 0);
  assert.ok(filter.estimatedFillRatio() < 1);
  assert.ok(filter.estimatedFalsePositiveRate() > 0);
  assert.ok(filter.estimatedFalsePositiveRate() < 1);
});

test('BloomFilter has zero false negatives and bounded false positives over 10,000 keys', () => {
  const target = 0.01;
  const filter = new BloomFilter(10_000, target);
  for (let index = 0; index < 10_000; index += 1) {
    filter.add(`present-key-${index}`);
  }
  for (let index = 0; index < 10_000; index += 1) {
    assert.equal(filter.mightContain(`present-key-${index}`), true, `false negative at ${index}`);
  }

  let falsePositives = 0;
  const absentKeys = 20_000;
  for (let index = 0; index < absentKeys; index += 1) {
    if (filter.mightContain(`absent-key-${index}`)) {
      falsePositives += 1;
    }
  }
  const measuredRate = falsePositives / absentKeys;
  assert.ok(measuredRate < 0.025, `false-positive rate ${measuredRate} exceeded 2.5%`);
});

test('BloomFilter addMany and build support strings, bytes, and generators', () => {
  const filter = new BloomFilter(10);
  assert.equal(filter.addMany(['one', Buffer.from('two'), new Uint8Array([51])]), filter);
  assert.equal(filter.mightContain('one'), true);
  assert.equal(filter.mightContain(Buffer.from('two')), true);
  assert.equal(filter.mightContain(new Uint8Array([51])), true);

  function* keys() {
    yield 'alpha';
    yield 'beta';
  }
  const built = BloomFilter.build(keys(), 0.02);
  assert.equal(built.expectedItems, 2);
  assert.equal(built.mightContain('alpha'), true);
  assert.equal(built.mightContain('beta'), true);
  assert.equal(BloomFilter.build([]).mightContain('anything'), false);
});

test('BloomFilter serialization roundtrip preserves metadata, bits, and queries', () => {
  const filter = BloomFilter.build(Array.from({ length: 500 }, (_, index) => `key-${index}`), 0.01);
  const serialized = filter.serialize();
  assert.ok(serialized instanceof Uint8Array);
  assert.equal(serialized.length, 24 + Math.ceil(filter.bitCount / 8) + 4);

  const restored = BloomFilter.deserialize(serialized);
  assert.equal(restored.expectedItems, filter.expectedItems);
  assert.equal(restored.falsePositiveRate, filter.falsePositiveRate);
  assert.equal(restored.bitCount, filter.bitCount);
  assert.equal(restored.hashCount, filter.hashCount);
  assert.equal(restored.estimatedFillRatio(), filter.estimatedFillRatio());
  assert.equal(restored.estimatedFalsePositiveRate(), filter.estimatedFalsePositiveRate());
  assert.deepEqual(restored.serialize(), serialized);
  for (let index = 0; index < 500; index += 1) {
    assert.equal(restored.mightContain(`key-${index}`), true);
  }

  const fromBuffer = BloomFilter.deserialize(Buffer.from(serialized));
  assert.equal(fromBuffer.mightContain('key-0'), true);
});

test('BloomFilter deserialization rejects corruption and malformed buffers', () => {
  const serialized = BloomFilter.build(['one', 'two', 'three']).serialize();
  for (const offset of [0, 12, serialized.length - 5, serialized.length - 1]) {
    const corrupted = serialized.slice();
    corrupted[offset] ^= 0x01;
    assert.throws(() => BloomFilter.deserialize(corrupted), /checksum mismatch/i);
  }

  assert.throws(() => BloomFilter.deserialize(serialized.slice(0, -1)), /checksum mismatch|truncated/i);
  assert.throws(() => BloomFilter.deserialize(new Uint8Array()), /truncated/i);
  assert.throws(() => BloomFilter.deserialize('not bytes'), TypeError);
});

test('BloomFilter validates constructor and key inputs', () => {
  for (const invalid of [0, -1, 1.5, Number.NaN, 0x100000000]) {
    assert.throws(() => new BloomFilter(invalid), RangeError);
  }
  for (const invalid of [0, 1, -0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new BloomFilter(10, invalid), RangeError);
  }

  const filter = new BloomFilter(1);
  for (const invalid of [null, undefined, 1, {}, new ArrayBuffer(1)]) {
    assert.throws(() => filter.add(invalid), TypeError);
    assert.throws(() => filter.mightContain(invalid), TypeError);
  }
  assert.throws(() => filter.addMany(null), TypeError);
  assert.throws(() => BloomFilter.build(null), TypeError);
});
