import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';

import {
  BitReader,
  BitWriter,
  TimestampCodec,
  FloatCodec,
  GorillaChunkEncoder,
  GorillaChunkDecoder,
  Simple8b,
  Varint,
  simple8bEncode,
  simple8bDecode,
  varintEncode,
  varintDecode,
  GORILLA_CHUNK_MAGIC,
  GORILLA_CHUNK_HEADER_BYTES,
} from '../src/tsdb/compression.mjs';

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

/** @param {number[]} actual @param {number[]} expected */
function assertFloatValues(actual, expected) {
  assert.equal(actual.length, expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    assert.ok(
      Object.is(actual[index], expected[index]),
      `float mismatch at ${index}: ${actual[index]} !== ${expected[index]}`,
    );
  }
}

/** @param {Array<{ timestamp: number | bigint, value: number }>} actual @param {Array<{ timestamp: number | bigint, value: number }>} expected */
function assertSamples(actual, expected) {
  assert.equal(actual.length, expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    assert.equal(actual[index].timestamp, expected[index].timestamp, `timestamp at ${index}`);
    assert.ok(
      Object.is(actual[index].value, expected[index].value),
      `value mismatch at ${index}: ${actual[index].value} !== ${expected[index].value}`,
    );
  }
}

/** @param {number[]} values */
function assertFloatRoundTrip(values) {
  const encoded = FloatCodec.encode(values);
  assertFloatValues(FloatCodec.decode(encoded), values);
  assertFloatValues(FloatCodec.decode(Buffer.from(encoded)), values);
}

/** @param {Array<{ timestamp: number | bigint, value: number }>} samples */
function assertChunkRoundTrip(samples) {
  const encoded = GorillaChunkEncoder.encode(samples);
  const decoder = new GorillaChunkDecoder(encoded);
  assertSamples(/** @type {Array<{ timestamp: number | bigint, value: number }>} */ (decoder.decode()), samples);
  assertSamples(GorillaChunkDecoder.decode(encoded), samples);
  return decoder;
}

test('BitWriter and BitReader pack MSB-first across dynamic growth and signed bigint fields', () => {
  const writer = new BitWriter(0);
  assert.equal(writer.byteLength, 0);
  assert.equal(writer.writeBits(0b101, 3), writer);
  writer.writeBits(0b11111, 5);
  writer.writeBigIntBits(0x1ffn, 9);
  writer.writeBigIntBits(-1n, 7);
  assert.equal(writer.bitLength, 24);
  assert.equal(writer.byteLength, 3);
  assert.deepEqual(writer.toBuffer(), Uint8Array.of(0xbf, 0xff, 0xff));

  const reader = new BitReader(writer.toBuffer());
  assert.equal(reader.readBits(3), 0b101);
  assert.equal(reader.readBits(5), 0b11111);
  assert.equal(reader.readBigIntBits(9), 0x1ffn);
  assert.equal(BigInt.asIntN(7, reader.readBigIntBits(7)), -1n);
  assert.equal(reader.eof, true);
  assert.equal(reader.remainingBits, 0);
  assert.throws(() => reader.readBit(), /unexpected end/i);

  const partial = new BitReader(Uint8Array.of(0xff), 3);
  assert.equal(partial.readBits(3), 7);
  assert.throws(() => partial.readBit(), /unexpected end/i);
  assert.equal(new BitReader(new Uint8Array()).readBits(0), 0);
});

test('Bitstream APIs validate widths, values, inputs, and truncation', () => {
  const writer = new BitWriter(1);
  assert.throws(() => new BitWriter(-1), RangeError);
  assert.throws(() => writer.writeBit(2), RangeError);
  assert.throws(() => writer.writeBits(-1, 1), RangeError);
  assert.throws(() => writer.writeBits(4, 2), RangeError);
  assert.throws(() => writer.writeBits(0, 65), RangeError);
  assert.throws(() => writer.writeBigIntBits(1, 1), TypeError);
  assert.throws(() => writer.writeBigIntBits(256n, 8), RangeError);
  assert.throws(() => new BitReader('bytes'), TypeError);
  assert.throws(() => new BitReader(new Uint8Array(1), 9), RangeError);
  assert.throws(() => new BitReader(new Uint8Array(1)).readBits(54), RangeError);
  assert.throws(() => new BitReader(new Uint8Array(1)).readBigIntBits(9), /unexpected end/i);
  assert.throws(() => new BitReader(new Uint8Array(1)).skipBits(9), RangeError);
});

test('TimestampCodec roundtrips empty, one, two, regular, jittered, and decreasing streams', () => {
  const streams = [
    [],
    [1_700_000_000_000],
    [1_700_000_000_000, 1_700_000_010_000],
    Array.from({ length: 100 }, (_, index) => 1_700_000_000_000 + index * 10_000),
    [1000, 2000, 3950, 6100, 7950, 10_100, 12_000],
    [10_000, 9000, 8950, 9200, 8000, 8000, 12_000],
  ];
  for (const timestamps of streams) {
    const encoded = TimestampCodec.encode(timestamps);
    assert.deepEqual(TimestampCodec.decode(encoded), timestamps);
    assert.deepEqual(TimestampCodec.decode(Buffer.from(encoded)), timestamps);
  }

  const streaming = new TimestampCodec();
  for (const timestamp of streams[4]) {
    assert.equal(streaming.append(timestamp), streaming);
  }
  assert.deepEqual(TimestampCodec.decode(streaming.finish()), streams[4]);
  assert.equal(streaming.count, streams[4].length);
});

test('TimestampCodec covers every delta-of-delta bucket boundary', () => {
  const changes = [
    0n,
    -63n, 64n, -64n, 65n,
    -255n, 256n, -256n, 257n,
    -2047n, 2048n, -2048n, 2049n,
    1_000_000_000_000n, -1_000_000_000_000n,
  ];
  const timestamps = [0n, 0n];
  let delta = 0n;
  for (const change of changes) {
    delta += change;
    timestamps.push(timestamps.at(-1) + delta);
  }
  assert.deepEqual(TimestampCodec.decode(TimestampCodec.encode(timestamps)), timestamps);
});

test('TimestampCodec preserves the complete signed 64-bit range and huge jumps', () => {
  const minimum = -(1n << 63n);
  const maximum = (1n << 63n) - 1n;
  const timestamps = [minimum, maximum, minimum + 1n, maximum - 1n, 0n, maximum];
  const encoded = TimestampCodec.encode(timestamps);
  assert.deepEqual(TimestampCodec.decode(encoded), timestamps);

  const mixed = new TimestampCodec();
  mixed.append(1).append(2n).append(10_000);
  assert.deepEqual(TimestampCodec.decode(mixed.toBuffer()), [1n, 2n, 10_000n]);
  assert.throws(() => TimestampCodec.encode([1.5]), RangeError);
  assert.throws(() => TimestampCodec.encode([1n << 64n]), RangeError);
  assert.throws(() => TimestampCodec.encode(['1']), TypeError);
  assert.throws(() => TimestampCodec.decode(new Uint8Array()), /truncated/i);
});

test('FloatCodec losslessly handles constants, special values, subnormals, and full-width XOR blocks', () => {
  const values = [
    0,
    -0,
    +0,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MIN_VALUE,
    -Number.MIN_VALUE,
    Number.MIN_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_VALUE,
    -Number.MAX_VALUE,
    2.2250738585072014e-308,
    -2.2250738585072014e-308,
    Math.PI,
    Math.PI,
    Math.PI,
  ];
  assertFloatRoundTrip(values);
  assertFloatRoundTrip(Array.from({ length: 1000 }, () => 42.125));

  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, 0xfedcba9876543210n, false);
  const fullWidth = view.getFloat64(0, false);
  assertFloatRoundTrip([0, fullWidth, 0, fullWidth]);
});

test('FloatCodec roundtrips arbitrary IEEE 754 bit patterns', () => {
  const random = mulberry32(0x5eed1234);
  const view = new DataView(new ArrayBuffer(8));
  const values = [];
  const patterns = [];
  for (let index = 0; index < 5000; index += 1) {
    const high = Math.floor(random() * 0x100000000) >>> 0;
    const low = Math.floor(random() * 0x100000000) >>> 0;
    const bits = (BigInt(high) << 32n) | BigInt(low);
    view.setBigUint64(0, bits, false);
    patterns.push(bits);
    values.push(view.getFloat64(0, false));
  }

  const decoded = FloatCodec.decode(FloatCodec.encode(values));
  assertFloatValues(decoded, values);
  for (let index = 0; index < decoded.length; index += 1) {
    if (!Number.isNaN(values[index])) {
      view.setFloat64(0, decoded[index], false);
      assert.equal(view.getBigUint64(0, false), patterns[index], `bit pattern at ${index}`);
    }
  }
  assert.throws(() => FloatCodec.encode(['1']), TypeError);
  assert.throws(() => FloatCodec.decode(new Uint8Array()), /truncated/i);
});

test('GorillaChunk handles empty, one-sample, and two-sample chunks with metadata', () => {
  const empty = assertChunkRoundTrip([]);
  assert.equal(empty.count, 0);
  assert.equal(empty.sampleCount, 0);
  assert.equal(empty.minTs, null);
  assert.equal(empty.maxTs, null);
  assert.equal(empty.rawByteSize, 0);
  assert.equal(empty.compressedByteSize, 0);
  assert.equal(empty.compressionRatio, 1);
  assert.deepEqual(empty.decodeRange(), []);
  assert.equal(empty.at(0), undefined);
  assert.throws(() => empty.get(0), RangeError);

  const one = assertChunkRoundTrip([{ timestamp: 1234, value: -0 }]);
  assert.equal(one.minTimestamp, 1234);
  assert.equal(one.maxTimestamp, 1234);
  assert.ok(Object.is(one.get(0).value, -0));
  assert.ok(Object.is(one.at(-1).value, -0));
  assert.ok(Object.is(one.decode(0).value, -0));
  assert.deepEqual(one.decodePairs(), [[1234, -0]]);

  assertChunkRoundTrip([
    { timestamp: 1000, value: 1.25 },
    { timestamp: 2000, value: 1.25 },
  ]);
});

test('GorillaChunk snapshots are frozen while streaming appends continue', () => {
  const encoder = new GorillaChunkEncoder();
  encoder.append(1000, 1.5);
  const first = encoder.snapshot();
  const firstCopy = first.slice();
  encoder.append({ timestamp: 2000, value: 2.5 });
  encoder.append([3000, 3.5]);
  encoder.append({ ts: 4000, value: 4.5 });
  const second = encoder.freeze();

  assert.deepEqual(first, firstCopy);
  assert.equal(new GorillaChunkDecoder(first).count, 1);
  assert.equal(new GorillaChunkDecoder(second).count, 4);
  assert.equal(encoder.count, 4);
  assert.equal(encoder.rawSize, 64);
  assert.deepEqual(encoder.toBuffer(), second);
  assert.deepEqual([...new GorillaChunkDecoder(second)].map((sample) => sample.value), [1.5, 2.5, 3.5, 4.5]);
  assert.deepEqual(new GorillaChunkDecoder(second).toBuffer(), second);
});

test('GorillaChunk random and range-filtered decoding honor open and inclusive bounds', () => {
  const samples = Array.from({ length: 20 }, (_, index) => ({
    timestamp: (index + 1) * 1000,
    value: index % 4 === 0 ? index : index * 1.25,
  }));
  const decoder = assertChunkRoundTrip(samples);
  for (let index = 0; index < samples.length; index += 1) {
    assert.equal(decoder.get(index).timestamp, samples[index].timestamp);
    assert.ok(Object.is(decoder.get(index).value, samples[index].value));
  }
  assert.equal(decoder.at(-1).timestamp, 20_000);
  assert.equal(decoder.at(-21), undefined);
  assert.throws(() => decoder.get(20), RangeError);

  assert.deepEqual(decoder.decodeRange(5000, 8000).map((sample) => sample.timestamp), [5000, 6000, 7000, 8000]);
  assert.deepEqual(
    decoder.range(5000, 8000, { inclusiveStart: false, inclusiveEnd: false })
      .map((sample) => sample.timestamp),
    [6000, 7000],
  );
  assert.deepEqual(decoder.decodeRange(undefined, 2000).map((sample) => sample.timestamp), [1000, 2000]);
  assert.deepEqual(decoder.decodeRange(19_000).map((sample) => sample.timestamp), [19_000, 20_000]);
  assert.deepEqual(decoder.decodeRange(8000, 5000), []);
  assert.throws(() => decoder.decodeRange(1, 2, { inclusiveStart: 'yes' }), TypeError);
});

test('GorillaChunk roundtrips step functions, jitter, negative delta-of-delta, and special floats', () => {
  const special = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0, +0, Number.MIN_VALUE];
  const samples = [
    { timestamp: 10_000, value: 5 },
    { timestamp: 20_000, value: 5 },
    { timestamp: 29_000, value: 5 },
    { timestamp: 41_000, value: 100 },
    { timestamp: 50_000, value: 100 },
    { timestamp: 49_000, value: -50 },
    { timestamp: 100_000_000_000, value: -50 },
  ];
  special.forEach((value, index) => samples.push({ timestamp: 200_000_000_000 + index, value }));
  assertChunkRoundTrip(samples);
});

test('GorillaChunk preserves bigint timestamps and actual min/max bounds', () => {
  const minimum = -(1n << 63n);
  const maximum = (1n << 63n) - 1n;
  const samples = [
    { timestamp: maximum, value: 1 },
    { timestamp: minimum, value: 2 },
    { timestamp: 0n, value: 3 },
  ];
  const decoder = assertChunkRoundTrip(samples);
  assert.equal(decoder.minTs, minimum);
  assert.equal(decoder.maxTs, maximum);
  assert.deepEqual(decoder.decodeRange(-1n, 1n).map((sample) => sample.timestamp), [0n]);
});

test('24,000 synthetic CPU, memory, sine, and random samples roundtrip exactly', () => {
  const random = mulberry32(0xc0ffee42);
  const encoder = new GorillaChunkEncoder();
  const expected = [];
  const base = 1_700_000_000_000;
  const perSeries = 6000;

  for (let index = 0; index < perSeries; index += 1) {
    const timestamp = base + index * 10_000;
    const value = 42 + Math.sin(index / 90) * 8 + (random() - 0.5) * 0.01;
    encoder.append(timestamp, value);
    expected.push({ timestamp, value });
  }
  for (let index = 0; index < perSeries; index += 1) {
    const timestamp = base + perSeries * 10_000 + index * 10_000 + Math.floor(random() * 21) - 10;
    const value = 0.6 + Math.floor(index / 500) * 0.01 + (index % 100 === 0 ? 0.001 : 0);
    encoder.append(timestamp, value);
    expected.push({ timestamp, value });
  }
  for (let index = 0; index < perSeries; index += 1) {
    const timestamp = base + perSeries * 20_000 + index * 10_000;
    const value = Math.sin(index / 1000) * Math.cos(index / 250) * 100;
    encoder.append(timestamp, value);
    expected.push({ timestamp, value });
  }
  for (let index = 0; index < perSeries; index += 1) {
    const timestamp = base + perSeries * 30_000 + index * 10_000 + Math.floor(random() * 2001) - 1000;
    const value = (random() - 0.5) * 2 ** (Math.floor(random() * 80) - 40);
    encoder.append(timestamp, value);
    expected.push({ timestamp, value });
  }

  assert.equal(expected.length, 24_000);
  const decoder = new GorillaChunkDecoder(encoder.snapshot());
  const actual = decoder.decode();
  assertSamples(actual, expected);
  for (const index of [0, 1, 5999, 6000, 11_999, 12_000, 17_999, 18_000, 23_999]) {
    assert.equal(decoder.get(index).timestamp, expected[index].timestamp);
    assert.ok(Object.is(decoder.get(index).value, expected[index].value));
  }
});

test('regular 10-second telemetry compresses more than five times versus 16 bytes per sample', () => {
  const encoder = new GorillaChunkEncoder();
  const samples = 5000;
  for (let index = 0; index < samples; index += 1) {
    const value = 50 + Math.floor(index / 120) / 10;
    encoder.append(1_700_000_000_000 + index * 10_000, value);
  }
  const bytes = encoder.snapshot();
  const decoder = new GorillaChunkDecoder(bytes);
  assert.equal(decoder.rawByteSize, samples * 16);
  assert.equal(decoder.rawSize, samples * 16);
  assert.equal(decoder.compressedSize, decoder.compressedByteSize);
  assert.equal(decoder.serializedByteSize, bytes.length);
  assert.equal(decoder.ratio, decoder.compressionRatio);
  assert.ok(decoder.compressionRatio > 5, `payload ratio was ${decoder.compressionRatio}`);
  assert.ok(bytes.length * 5 < samples * 16, `serialized ratio was ${samples * 16 / bytes.length}`);
});

test('GorillaChunk validates magic, lengths, truncation, and CRC32C corruption', () => {
  const encoded = GorillaChunkEncoder.encode(Array.from({ length: 20 }, (_, index) => ({
    timestamp: index * 10_000,
    value: index * 0.5,
  })));
  assert.deepEqual(encoded.subarray(0, 4), GORILLA_CHUNK_MAGIC);
  assert.equal(GORILLA_CHUNK_HEADER_BYTES, 64);

  for (const offset of [16, GORILLA_CHUNK_HEADER_BYTES, encoded.length - 5, encoded.length - 1]) {
    const corrupted = encoded.slice();
    corrupted[offset] ^= 0x01;
    assert.throws(() => new GorillaChunkDecoder(corrupted), /checksum mismatch/i);
  }
  const badMagic = encoded.slice();
  badMagic[0] ^= 0x01;
  assert.throws(() => new GorillaChunkDecoder(badMagic), /magic/i);
  assert.throws(() => new GorillaChunkDecoder(encoded.slice(0, -1)), /length|truncated/i);
  assert.throws(() => new GorillaChunkDecoder(new Uint8Array()), /truncated/i);
  assert.throws(() => new GorillaChunkDecoder('bytes'), TypeError);
});

test('Varint handles standard vectors, safe and 64-bit integers, streaming reads, and signed values', () => {
  const vectors = [
    [0, [0x00]],
    [1, [0x01]],
    [127, [0x7f]],
    [128, [0x80, 0x01]],
    [300, [0xac, 0x02]],
    [Number.MAX_SAFE_INTEGER, [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f]],
    [(1n << 64n) - 1n, [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]],
  ];
  for (const [value, expected] of vectors) {
    const encoded = Varint.encode(value);
    assert.deepEqual(encoded, Uint8Array.from(expected));
    assert.equal(Varint.decode(encoded), value);
    assert.equal(Varint.decodeBigInt(encoded), BigInt(value));
    assert.deepEqual(varintEncode(value), encoded);
    assert.equal(varintDecode(encoded), value);
  }

  const joined = Buffer.concat([Buffer.from(Varint.encode(300)), Buffer.from(Varint.encode(1))]);
  const first = Varint.read(joined);
  assert.equal(first.value, 300);
  assert.equal(first.bytesRead, 2);
  assert.equal(first.offset, 2);
  assert.equal(Varint.read(joined, first.offset).value, 1);

  for (const value of [0, -1, 1, -300, 300, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, -(1n << 63n), (1n << 63n) - 1n]) {
    assert.equal(Varint.decodeSigned(Varint.encodeSigned(value)), value);
  }
  assert.throws(() => Varint.decode(Uint8Array.of(0x80)), /truncated/i);
  assert.throws(() => Varint.decode(Uint8Array.of(0, 0)), /trailing/i);
  assert.throws(() => Varint.encode(-1), RangeError);
});

test('Simple8b roundtrips all widths, bigint counters, empty lists, and posting-list-shaped data', () => {
  const widthBoundaries = [0, 1];
  for (const width of [1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 15, 20, 30]) {
    widthBoundaries.push(2 ** width - 1);
  }
  widthBoundaries.push(Number.MAX_SAFE_INTEGER);
  assert.deepEqual(Simple8b.decode(Simple8b.encode([])), []);
  assert.deepEqual(Simple8b.decode(Simple8b.encode(widthBoundaries)), widthBoundaries);

  const runs = [...Array(240).fill(0), ...Array(120).fill(1), 7];
  const encodedRuns = Simple8b.encode(runs);
  assert.equal(encodedRuns.length, 27);
  assert.deepEqual(Simple8b.decode(encodedRuns), runs);

  const bigints = [0n, 1n, (1n << 60n) - 1n, 2n ** 59n, 42n];
  assert.deepEqual(Simple8b.decode(Simple8b.encode(bigints)), bigints);

  const random = mulberry32(0x51e8b);
  const values = [];
  let current = 0n;
  for (let index = 0; index < 2000; index += 1) {
    current += BigInt(Math.floor(random() * 16));
    values.push(current);
  }
  assert.deepEqual(simple8bDecode(simple8bEncode(values)), values);
  assert.deepEqual(Simple8b.decode(Buffer.from(Simple8b.encode(values))), values);

  const postings = Array.from({ length: 2000 }, (_, index) => index * 3);
  const compressed = Simple8b.encode(postings);
  assert.ok(compressed.length < postings.length * 4);
  assert.deepEqual(Simple8b.decode(compressed), postings);
  assert.throws(() => Simple8b.encode([1n << 60n]), RangeError);
  assert.throws(() => Simple8b.encode([-1]), RangeError);
  assert.throws(() => Simple8b.decode(Simple8b.encode([1, 2]).slice(0, -1)), /truncated|trailing/i);
});
