import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readdir, readFile } from 'node:fs/promises';

import * as facade from '../src/tsdb/compression.mjs';
import { BitReader, BitWriter } from '../src/tsdb/compression/bit-stream.mjs';
import { FloatCodec, readFloats } from '../src/tsdb/compression/float.mjs';
import {
  GORILLA_CHUNK_HEADER_BYTES,
  GORILLA_CHUNK_MAGIC,
  GorillaChunkDecoder,
  GorillaChunkEncoder,
} from '../src/tsdb/compression/gorilla.mjs';
import { simple8bDecode, simple8bEncode, Simple8b } from '../src/tsdb/compression/simple8b.mjs';
import { readTimestamps, TimestampCodec } from '../src/tsdb/compression/timestamp.mjs';
import {
  decodeVarint,
  encodeVarint,
  Varint,
  varintDecode,
  varintEncode,
} from '../src/tsdb/compression/varint.mjs';

const expectedExports = [
  'BitReader',
  'BitWriter',
  'FloatCodec',
  'GORILLA_CHUNK_HEADER_BYTES',
  'GORILLA_CHUNK_MAGIC',
  'GorillaChunkDecoder',
  'GorillaChunkEncoder',
  'Simple8b',
  'TimestampCodec',
  'Varint',
  'decodeVarint',
  'encodeVarint',
  'simple8bDecode',
  'simple8bEncode',
  'varintDecode',
  'varintEncode',
].sort();

/** @param {string} hex @returns {Uint8Array} */
function fromHex(hex) {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

/** @param {Uint8Array} bytes @returns {string} */
function toHex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

test('compression facade retains the exact public exports and submodule identities', () => {
  assert.deepEqual(Object.keys(facade).sort(), expectedExports);
  assert.equal(facade.BitReader, BitReader);
  assert.equal(facade.BitWriter, BitWriter);
  assert.equal(facade.TimestampCodec, TimestampCodec);
  assert.equal(facade.FloatCodec, FloatCodec);
  assert.equal(facade.GorillaChunkEncoder, GorillaChunkEncoder);
  assert.equal(facade.GorillaChunkDecoder, GorillaChunkDecoder);
  assert.equal(facade.Simple8b, Simple8b);
  assert.equal(facade.Varint, Varint);
  assert.equal(facade.simple8bEncode, simple8bEncode);
  assert.equal(facade.simple8bDecode, simple8bDecode);
  assert.equal(facade.varintEncode, varintEncode);
  assert.equal(facade.varintDecode, varintDecode);
  assert.equal(facade.encodeVarint, encodeVarint);
  assert.equal(facade.decodeVarint, decodeVarint);
  assert.equal(facade.encodeVarint, facade.varintEncode);
  assert.equal(facade.decodeVarint, facade.varintDecode);
  assert.equal(facade.GORILLA_CHUNK_MAGIC, GORILLA_CHUNK_MAGIC);
  assert.equal(facade.GORILLA_CHUNK_HEADER_BYTES, GORILLA_CHUNK_HEADER_BYTES);
});

test('decomposed codecs reproduce legacy binary fixtures and decode persisted bytes', () => {
  const timestamps = [1000, 2000, 3950, 6100, 7950, 10_100, 12_000];
  const timestampHex = '000000000700000000000003e800000000000003e8ebb5dc7e6d3e92bc05';
  assert.equal(toHex(facade.TimestampCodec.encode(timestamps)), timestampHex);
  assert.deepEqual(facade.TimestampCodec.decode(fromHex(timestampHex)), timestamps);

  const floats = [0, -0, Number.NaN, Number.POSITIVE_INFINITY, Math.PI, Math.PI];
  const floatHex = '000000060000000000000000c007806fffe000e177ffc90fdaa22168c0';
  assert.equal(toHex(facade.FloatCodec.encode(floats)), floatHex);
  const decodedFloats = facade.FloatCodec.decode(fromHex(floatHex));
  assert.equal(decodedFloats.length, floats.length);
  for (let index = 0; index < floats.length; index += 1) {
    assert.ok(Object.is(decodedFloats[index], floats[index]), `float at ${index}`);
  }

  const samples = [[1000, 1.5], [2000, 1.5], [3950, -0]];
  const chunkHex = '4147523101000040000000030000000000000000000003e80000000000000f6e0000000000000030000000000000001e3ff999999999999a000000120000000c00000000000003e800000000000003e8ebb53ff8000000000000601b7ff0069038c1';
  assert.equal(toHex(facade.GorillaChunkEncoder.encode(samples)), chunkHex);
  const decodedSamples = facade.GorillaChunkDecoder.decode(fromHex(chunkHex));
  assert.deepEqual(decodedSamples.map(({ timestamp }) => timestamp), [1000, 2000, 3950]);
  assert.ok(Object.is(decodedSamples[2].value, -0));

  const integers = [...Array(240).fill(0), ...Array(120).fill(1), 7];
  const simple8bHex = '00e90200000000000000001000000000000000f000000000000007';
  assert.equal(toHex(facade.Simple8b.encode(integers)), simple8bHex);
  assert.deepEqual(facade.Simple8b.decode(fromHex(simple8bHex)), integers);

  const uint64Max = (1n << 64n) - 1n;
  const varintHex = 'ffffffffffffffffff01';
  assert.equal(toHex(facade.Varint.encode(uint64Max)), varintHex);
  assert.equal(facade.Varint.decode(fromHex(varintHex)), uint64Max);
  assert.equal(toHex(facade.Varint.encodeSigned(-(1n << 63n))), varintHex);
  assert.equal(facade.Varint.decodeSigned(fromHex(varintHex)), -(1n << 63n));
});

test('implementation submodules compose directly without passing through the facade', () => {
  const timestampValues = [1n, 2n, 10_000n, -(1n << 63n), (1n << 63n) - 1n];
  const timestampCodec = new TimestampCodec();
  for (const value of timestampValues) timestampCodec.append(value);
  const timestampBytes = timestampCodec.finish();
  const timestampReader = new BitReader(timestampBytes.subarray(5));
  assert.deepEqual(readTimestamps(timestampReader, timestampValues.length, true), timestampValues);
  assert.deepEqual(TimestampCodec.decode(timestampBytes), timestampValues);

  const floatValues = [Number.MIN_VALUE, -0, Number.MAX_VALUE, Math.PI];
  const floatCodec = new FloatCodec(floatValues);
  const floatReader = new BitReader(floatCodec.toBuffer().subarray(4));
  const decodedFloats = readFloats(floatReader, floatValues.length);
  for (let index = 0; index < floatValues.length; index += 1) {
    assert.ok(Object.is(decodedFloats[index], floatValues[index]), `float at ${index}`);
  }

  const packedValues = [0n, 1n, 3n, 255n, 65_535n, (1n << 60n) - 1n];
  assert.deepEqual(simple8bDecode(simple8bEncode(packedValues)), packedValues);
  assert.equal(varintDecode(varintEncode(uint64Max())), uint64Max());
  assert.equal(decodeVarint(encodeVarint(300)), 300);
  assert.equal(Simple8b, facade.Simple8b);
  assert.equal(Varint, facade.Varint);

  const writer = new BitWriter(0);
  writer.writeBits(0b101, 3).writeBigIntBits(0x1ffn, 9).writeBit(true);
  const reader = new BitReader(writer.toBuffer(), writer.bitLength);
  assert.equal(reader.readBits(3), 0b101);
  assert.equal(reader.readBigIntBits(9), 0x1ffn);
  assert.equal(reader.readBit(), 1);
  assert.equal(reader.eof, true);
});

/** @returns {bigint} */
function uint64Max() {
  return (1n << 64n) - 1n;
}

test('large streaming chunks are identical through facade and direct encoders', () => {
  const direct = new GorillaChunkEncoder();
  const publicEncoder = new facade.GorillaChunkEncoder();
  for (let index = 0; index < 10_000; index += 1) {
    const timestamp = 1_700_000_000_000 + index * 10_000 + (index % 7);
    const value = Math.sin(index / 100) * 100 + (index % 11) / 10;
    direct.append(timestamp, value);
    publicEncoder.append({ timestamp, value });
  }
  const directBytes = direct.snapshot();
  assert.deepEqual(publicEncoder.snapshot(), directBytes);

  const decoder = new GorillaChunkDecoder(directBytes);
  assert.equal(decoder.count, 10_000);
  assert.equal(decoder.minTimestamp, 1_700_000_000_000);
  assert.equal(decoder.maxTimestamp, 1_700_000_000_000 + 9999 * 10_000 + 9999 % 7);
  assert.equal(decoder.at(-1).timestamp, decoder.maxTimestamp);
  assert.equal(decoder.decodeRange(1_700_000_010_000, 1_700_000_020_000).length, 1);
  assert.deepEqual(decoder.toBuffer(), directBytes);
});

test('compression implementation is modular, relative-only, and behind a clean facade', async () => {
  const directory = new URL('../src/tsdb/compression/', import.meta.url);
  const names = (await readdir(directory)).filter((name) => name.endsWith('.mjs')).sort();
  assert.deepEqual(names, [
    'bit-stream.mjs',
    'float.mjs',
    'gorilla.mjs',
    'shared.mjs',
    'simple8b.mjs',
    'timestamp.mjs',
    'varint.mjs',
  ]);

  for (const name of names) {
    const source = await readFile(new URL(name, directory), 'utf8');
    assert.doesNotMatch(source, /from\s+['"][^'"]*compression\.mjs['"]/u, `${name} must not import the facade`);
    for (const match of source.matchAll(/(?:from\s+|import\s*)['"]([^'"]+)['"]/g)) {
      const specifier = match[1];
      assert.ok(
        specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../'),
        `${name}: external dependency ${specifier}`,
      );
    }
  }

  const facadeSource = await readFile(new URL('../src/tsdb/compression.mjs', import.meta.url), 'utf8');
  const codeOnly = facadeSource.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  const statements = codeOnly.split(';').map((statement) => statement.trim()).filter(Boolean);
  assert.ok(facadeSource.split('\n').length <= 20);
  for (const statement of statements) assert.match(statement, /^export\s/u);
  assert.doesNotMatch(facadeSource, /^\s*import\s/mu);
  assert.doesNotMatch(facadeSource, /\b(?:class|function)\s+[A-Za-z_$]/u);
});
