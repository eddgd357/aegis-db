import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BoolCodec,
  COLUMN_CODECS,
  COLUMN_TYPES,
  Float64Codec,
  Int32Codec,
  StringCodec,
  bitPack,
  bitUnpack,
  bitWidth,
  decodeBool,
  decodeColumn,
  decodeDictionary,
  decodeFloat64,
  decodeInt32,
  decodeRLE,
  decodeString,
  decodeValidityBitmap,
  deltaDecode,
  deltaEncode,
  dictionaryDecode,
  dictionaryEncode,
  encodeBool,
  encodeColumn,
  encodeFloat64,
  encodeInt32,
  encodeString,
  encodeValidityBitmap,
  rleDecode,
  rleEncode,
} from '../src/columnar/encodings.mjs';
import {
  COLUMN_FILE_FOOTER_SIZE,
  COLUMN_PAGE_HEADER_SIZE,
  ColumnChecksumError,
  ColumnFileFormatError,
  ColumnFileReader,
  ColumnFileWriter,
  openColumnFile,
  rowGroupMayMatch,
  writeColumnFile,
  zoneMapMayMatch,
} from '../src/columnar/column-file.mjs';

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-columnar-'));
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

const SCHEMA = Object.freeze([
  { name: 'id', type: 'int32' },
  { name: 'score', type: 'float64' },
  { name: 'category', type: 'string' },
  { name: 'active', type: 'bool' },
]);

/** @param {number} count @returns {Record<string, any>[]} */
function mixedRows(count = 5000) {
  const random = mulberry32(0xc01a4a7);
  return Array.from({ length: count }, (_unused, index) => ({
    id: index * 3 - 7000,
    score: index % 17 === 0 ? null : Math.round(random() * 1_000_000) / 100,
    category: index % 11 === 0 ? null : ['alpha', 'beta', 'beta', 'gamma'][index % 4],
    active: index % 9 === 0 ? null : index % 2 === 0,
    constant: 'same-value',
  }));
}

test('bit packing supports every width, unsigned limits, and strict padding', () => {
  const random = mulberry32(19);
  for (let width = 0; width <= 32; width += 1) {
    const maximum = width === 32 ? 0xffffffff : 2 ** width - 1;
    const values = Array.from({ length: 137 }, (_unused, index) => (
      width === 0 ? 0 : (index * 977 + Math.floor(random() * (maximum + 1))) % (maximum + 1)
    ));
    const packed = bitPack(values, width);
    assert.equal(packed.length, Math.ceil(values.length * width / 8));
    assert.deepEqual(Array.from(bitUnpack(packed, values.length, width)), values.map((value) => value >>> 0));
  }
  assert.equal(bitWidth(0), 0);
  assert.equal(bitWidth(1), 1);
  assert.equal(bitWidth(255), 8);
  assert.equal(bitWidth(0xffffffff), 32);
  assert.throws(() => bitPack([2], 1), RangeError);
  assert.throws(() => bitPack([-1], 8), RangeError);
  assert.throws(() => bitUnpack(Uint8Array.of(0x80), 1, 1), /padding/);
  assert.throws(() => bitUnpack(Uint8Array.of(0), 2, 9), RangeError);
});

test('validity bitmaps preserve null and undefined positions and reject malformed bytes', () => {
  const values = [null, 0, undefined, false, '', NaN, null, 1, 2];
  const bitmap = encodeValidityBitmap(values);
  assert.deepEqual(Array.from(bitmap), [0b10111010, 0b00000001]);
  assert.deepEqual(Array.from(decodeValidityBitmap(bitmap, values.length)), [0, 1, 0, 1, 1, 1, 0, 1, 1]);
  assert.deepEqual(decodeValidityBitmap(new Uint8Array(), 0), new Uint8Array());
  assert.throws(() => decodeValidityBitmap(bitmap, 8), RangeError);
  assert.throws(() => decodeValidityBitmap(Uint8Array.of(0xff), 1), /padding/);
});

test('dictionary and run-length encodings roundtrip primitive edge values', () => {
  const values = [null, 'null', 'number:NaN', NaN, -0, 0, NaN, false, true, false, null, 9n];
  const dictionary = dictionaryEncode(values);
  assert.ok(dictionary.dictionary.length < values.length);
  assert.equal(dictionary.dictionary.length, 9);
  const decoded = dictionaryDecode(dictionary);
  assert.deepEqual(decoded, values);
  assert.deepEqual(decodeDictionary(dictionary), values);
  const runs = rleEncode(['a', 'a', 'b', NaN, NaN, -0, 0, null, null]);
  assert.deepEqual(runs.slice(0, 4), [
    { value: 'a', count: 2 },
    { value: 'b', count: 1 },
    { value: NaN, count: 2 },
    { value: -0, count: 1 },
  ]);
  assert.deepEqual(rleDecode(runs), ['a', 'a', 'b', NaN, NaN, -0, 0, null, null]);
  assert.deepEqual(decodeRLE([['x', 2], ['y', 1]]), ['x', 'x', 'y']);
  assert.throws(() => dictionaryDecode({ dictionary: [], indices: Uint32Array.of(1) }), RangeError);
  assert.throws(() => rleDecode([{ value: 'x', count: 0 }]), RangeError);
});

test('delta-binary bit packing handles extremes, descending sequences, and random int32 data', () => {
  const cases = [
    [],
    [42],
    [-2147483648, 2147483647, -2147483648, 0],
    [100, 99, 98, 97, 96],
    Array.from({ length: 1000 }, (_unused, index) => index * 7 - 3000),
  ];
  const random = mulberry32(0xde17a);
  cases.push(Array.from({ length: 1000 }, () => Math.floor(random() * 0x100000000) - 0x80000000));
  for (const values of cases) {
    const encoded = deltaEncode(values);
    assert.deepEqual(deltaDecode(encoded), values);
    assert.ok(encoded instanceof Uint8Array);
  }
  const sequential = deltaEncode(Array.from({ length: 10_000 }, (_unused, index) => index));
  assert.ok(sequential.length < 40_000 / 20, `sequential delta size ${sequential.length}`);
  const corrupted = deltaEncode([1, 2, 3, 4]).slice();
  corrupted[5] = 54;
  assert.throws(() => deltaDecode(corrupted), /bit width/);
  assert.throws(() => deltaDecode(deltaEncode([1, 2]).subarray(0, -1)), /truncated|length/);
  assert.throws(() => deltaEncode([0, 2 ** 31]), RangeError);
});

test('all typed codecs roundtrip nulls, Unicode, booleans, and special float64 values', () => {
  const cases = [
    ['int32', [null, -2147483648, -1, 0, 1, 2147483647, undefined, 17]],
    ['float64', [null, NaN, Infinity, -Infinity, -0, 0, Math.PI, undefined]],
    ['string', [null, '', 'ascii', 'héllo 世界', '🚀'.repeat(20), undefined]],
    ['bool', [null, true, false, false, true, undefined]],
  ];
  for (const [type, values] of cases) {
    for (const encoding of ['plain', 'rle', 'dictionary', 'auto']) {
      const bytes = encodeColumn(values, type, { encoding });
      assert.deepEqual(decodeColumn(bytes, type), values.map((value) => value ?? null), `${type}/${encoding}`);
    }
    assert.equal(decodeColumn(encodeColumn(values, type)).length, values.length);
  }
  for (const encoding of ['plain', 'rle', 'dictionary', 'delta', 'auto']) {
    const values = [-100, null, -99, -98, undefined, 50, 100000];
    assert.deepEqual(decodeInt32(encodeInt32(values, encoding)), [-100, null, -99, -98, null, 50, 100000]);
  }
  assert.deepEqual(decodeFloat64(encodeFloat64([1.25, null])), [1.25, null]);
  assert.deepEqual(decodeString(encodeString(['a', null])), ['a', null]);
  assert.deepEqual(decodeBool(encodeBool([true, null])), [true, null]);
  assert.deepEqual(COLUMN_TYPES, ['int32', 'float64', 'string', 'bool']);
  assert.equal(Int32Codec, COLUMN_CODECS.int32);
  assert.equal(Float64Codec, COLUMN_CODECS.float64);
  assert.equal(StringCodec, COLUMN_CODECS.string);
  assert.equal(BoolCodec, COLUMN_CODECS.bool);
  assert.deepEqual(Int32Codec.decode(Int32Codec.encode([4, null])), [4, null]);
});

test('automatic encoding compresses constant, skewed, and monotonic columns', () => {
  const constant = new Array(20_000).fill('a-long-constant-category-value');
  const plainConstant = encodeColumn(constant, 'string', 'plain');
  const autoConstant = encodeColumn(constant, 'string');
  assert.ok([2, 3].includes(autoConstant[6]), 'constant columns select RLE or a smaller singleton dictionary');
  assert.ok(autoConstant.length <= encodeColumn(constant, 'string', 'rle').length);
  assert.ok(autoConstant.length <= encodeColumn(constant, 'string', 'dictionary').length);
  assert.ok(autoConstant.length < plainConstant.length / 100);

  const skewed = Array.from({ length: 20_000 }, (_unused, index) => `category-${index % 8}`);
  const plainSkewed = encodeColumn(skewed, 'string', 'plain');
  const autoSkewed = encodeColumn(skewed, 'string');
  assert.equal(autoSkewed[6], 3, 'low-cardinality columns select dictionary encoding');
  assert.ok(autoSkewed.length < plainSkewed.length / 10);

  const monotonic = Array.from({ length: 20_000 }, (_unused, index) => index * 5);
  const autoDelta = encodeColumn(monotonic, 'int32');
  assert.equal(autoDelta[6], 4, 'monotonic integers select delta encoding');
  assert.ok(autoDelta.length < monotonic.length * 4 / 20);
  assert.deepEqual(decodeColumn(autoDelta), monotonic);
});

test('codec validation rejects bad types, ranges, truncation, and trailing bytes', () => {
  assert.throws(() => encodeColumn([1], 'int64'), RangeError);
  assert.throws(() => encodeColumn([1.5], 'int32'), TypeError);
  assert.throws(() => encodeColumn([2 ** 31], 'int32'), RangeError);
  assert.throws(() => encodeColumn([1], 'float64', 'delta'), RangeError);
  assert.throws(() => encodeColumn(['x'], 'string', 'unknown'), RangeError);
  assert.throws(() => decodeInt32(encodeString(['x'])), /type mismatch/);
  assert.throws(() => decodeColumn(encodeInt32([1, 2]).subarray(0, -1)), RangeError);
  assert.throws(() => decodeColumn(Uint8Array.of(1, 2, 3)), RangeError);
  const invalidBoolean = encodeBool([true], 'plain');
  invalidBoolean[invalidBoolean.length - 1] = 2;
  assert.throws(() => decodeBool(invalidBoolean), RangeError);
});

test('column files roundtrip skewed, sparse, constant, and random data across row groups', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'mixed.acf');
  const rows = mixedRows();
  const schema = [...SCHEMA, { name: 'constant', type: 'string' }];
  const writer = new ColumnFileWriter(path, schema, { rowGroupSize: 257, pageSize: 64, bloomFilters: ['category'] });
  writer.addRows(rows.slice(0, 100));
  for (const row of rows.slice(100)) writer.append(row);
  assert.equal(writer.rowCount, rows.length);
  const result = await writer.finish();
  assert.equal(await writer.finish(), result);
  assert.equal(result.rowCount, rows.length);
  assert.equal(result.rowGroupCount, Math.ceil(rows.length / 257));
  assert.equal(result.fileSize, (await fs.stat(path)).size);
  assert.ok(result.pageCount > result.rowGroupCount * schema.length);
  assert.ok(result.rawSize > 0);

  const reader = await ColumnFileReader.open(path);
  t.after(() => reader.close());
  assert.equal(reader.rowCount, rows.length);
  assert.deepEqual(reader.schema, schema);
  assert.equal(reader.rowGroups.length, result.rowGroupCount);
  assert.deepEqual(await reader.scan(), rows);
  assert.deepEqual(await reader.scan({ columns: ['category', 'id'] }), rows.map(({ category, id }) => ({ category, id })));
  assert.deepEqual(await reader.readColumn('id'), rows.map((row) => row.id));
  assert.deepEqual(await reader.readRowGroup(1), rows.slice(257, 514));
  assert.equal(await reader.verifyChecksum(), true);
  const zone = reader.rowGroups[0].columns.category.zoneMap;
  assert.equal(zone.min, 'alpha');
  assert.equal(zone.max, 'gamma');
  assert.equal(zone.nullCount, rows.slice(0, 257).filter((row) => row.category === null).length);
  assert.equal(zone.distinctEstimate, 3);
  assert.ok(reader.rowGroups[0].columns.category.bloomFilter !== null);
  assert.deepEqual(await fs.readdir(directory), ['mixed.acf']);
});

test('file-level compression ratio reflects lightweight encodings', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'compressed.acf');
  const rows = Array.from({ length: 20_000 }, (_unused, index) => ({
    id: index,
    category: 'constant-category-with-a-long-name',
    active: true,
  }));
  const result = await writeColumnFile(path, [
    { name: 'id', type: 'int32' },
    { name: 'category', type: 'string' },
    { name: 'active', type: 'bool' },
  ], rows, { rowGroupSize: 4096, pageSize: 1024 });
  assert.ok(result.compressionRatio > 10, `compression ratio ${result.compressionRatio}`);
  assert.ok(result.fileSize < result.rawSize / 10);
  const reader = await openColumnFile(path);
  t.after(() => reader.close());
  assert.deepEqual((await reader.scan({ columns: ['id', 'category', 'active'], limit: 1 }))[0], rows[0]);
});

test('zone maps prune irrelevant row groups without reading their pages', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'pruning.acf');
  const rows = Array.from({ length: 1000 }, (_unused, index) => ({ id: index, payload: `value-${index}` }));
  await writeColumnFile(path, [{ name: 'id', type: 'int32' }, { name: 'payload', type: 'string' }], rows, {
    rowGroupSize: 100,
    pageSize: 25,
  });
  const reader = await openColumnFile(path);
  t.after(() => reader.close());
  const selected = await reader.scan({ predicate: { column: 'id', op: '>=', value: 850 }, columns: ['id'] });
  assert.deepEqual(selected, rows.slice(850).map(({ id }) => ({ id })));
  assert.equal(reader.lastScanStats.rowGroupsSkipped, 8);
  assert.equal(reader.lastScanStats.rowGroupsRead, 2);
  assert.equal(reader.lastScanStats.pagesRead, 8);
  assert.equal(reader.lastScanStats.rowsReturned, 150);
  assert.equal(rowGroupMayMatch(reader.rowGroups[0], { column: 'id', op: '>', value: 500 }), false);
  assert.equal(rowGroupMayMatch(reader.rowGroups[9], { column: 'id', op: '<=', value: 950 }), true);
  assert.equal(zoneMapMayMatch(reader.rowGroups[0].columns.id.zoneMap, { column: 'id', op: '<', value: 0 }, 100), false);

  const empty = await reader.scan({ predicate: { column: 'id', op: '=', value: 5000 } });
  assert.deepEqual(empty, []);
  assert.equal(reader.lastScanStats.rowGroupsSkipped, 10);
  assert.equal(reader.lastScanStats.pagesRead, 0);
});

test('optional Bloom filters skip groups when zone maps cannot disprove equality', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'bloom.acf');
  const rows = Array.from({ length: 1200 }, (_unused, index) => ({
    id: index,
    category: ['a-value', 'm-value', 'z-value'][index % 3],
  }));
  await writeColumnFile(path, SCHEMA.slice(0, 1).concat({ name: 'category', type: 'string' }), rows, {
    rowGroupSize: 100,
    bloomFilters: true,
    bloomFalsePositiveRate: 0.000001,
  });
  const reader = await openColumnFile(path);
  t.after(() => reader.close());
  assert.deepEqual(await reader.scan({ predicate: { column: 'category', op: '=', value: 'm-absent' }, columns: ['id'] }), []);
  assert.equal(reader.lastScanStats.rowGroupsSkipped, 12);
  assert.equal(reader.lastScanStats.bloomSkips, 12);
  assert.equal(reader.lastScanStats.pagesRead, 0);
  const present = await reader.scan({ predicate: { category: 'm-value' }, columns: ['id'] });
  assert.equal(present.length, 400);
  assert.ok(reader.lastScanStats.bloomSkips < 12);
});

test('late materialization reads only projected pages containing selected rows', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'late.acf');
  const rows = Array.from({ length: 1000 }, (_unused, index) => ({
    id: index,
    payload: `payload-${index}-${'x'.repeat(100)}`,
  }));
  await writeColumnFile(path, [{ name: 'id', type: 'int32' }, { name: 'payload', type: 'string' }], rows, {
    rowGroupSize: 1000,
    pageSize: 100,
  });
  const reader = await openColumnFile(path);
  t.after(() => reader.close());
  assert.deepEqual(await reader.scan({ predicate: { id: 555 }, columns: ['payload'] }), [{ payload: rows[555].payload }]);
  assert.equal(reader.lastScanStats.rowGroupsSkipped, 0);
  assert.equal(reader.lastScanStats.pagesRead, 11, 'ten id pages plus one projected payload page');
  assert.equal(reader.lastScanStats.columnsMaterialized, 2);
  assert.equal(reader.lastScanStats.rowsReturned, 1);
  assert.deepEqual(await reader.scan({ predicate: { id: 5000 }, columns: ['payload'] }), []);
  assert.equal(reader.lastScanStats.pagesRead, 0);
});

test('structured predicates support boolean logic, null semantics, membership, offset, and limit', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'predicates.acf');
  const rows = mixedRows(300);
  const schema = [...SCHEMA, { name: 'constant', type: 'string' }];
  await writeColumnFile(path, schema, rows, { rowGroupSize: 70, pageSize: 32 });
  const reader = await openColumnFile(path);
  t.after(() => reader.close());
  const predicate = {
    and: [
      { column: 'id', op: '>=', value: -6900 },
      { or: [{ category: 'alpha' }, { category: { $eq: 'beta' } }] },
      { not: { column: 'active', op: '=', value: false } },
    ],
  };
  const expected = rows.filter((row) => row.id >= -6900
    && (row.category === 'alpha' || row.category === 'beta') && row.active === true);
  assert.deepEqual(await reader.scan(predicate), expected);
  assert.deepEqual(await reader.scan({ predicate: { column: 'category', op: 'is null' } }), rows.filter((row) => row.category === null));
  assert.deepEqual(await reader.scan({ predicate: { column: 'category', op: 'is not null' } }), rows.filter((row) => row.category !== null));
  assert.deepEqual(await reader.scan({ predicate: { column: 'id', op: 'in', value: [-7000, -6997, 999999] } }), rows.filter((row) => [-7000, -6997].includes(row.id)));
  assert.deepEqual(await reader.scan({ predicate: { column: 'id', op: 'not in', value: [-7000, -6997] } }), rows.filter((row) => ![-7000, -6997].includes(row.id)));
  const paged = await reader.scan({ columns: ['id'], offset: 10, limit: 7 });
  assert.deepEqual(paged, rows.slice(10, 17).map(({ id }) => ({ id })));
  assert.deepEqual(await reader.scan({ limit: 0 }), []);
  const functional = await reader.scan((row, index) => row.id === rows[index].id && index % 100 === 0, ['id']);
  assert.deepEqual(functional, [0, 100, 200].map((index) => ({ id: rows[index].id })));
});

test('empty, all-null, and non-finite columns preserve their values and zone maps', async (t) => {
  const directory = await temporaryDirectory(t);
  const emptyPath = join(directory, 'empty.acf');
  const emptyResult = await writeColumnFile(emptyPath, SCHEMA, []);
  assert.equal(emptyResult.rowCount, 0);
  assert.equal(emptyResult.rowGroupCount, 0);
  const empty = await openColumnFile(emptyPath);
  assert.deepEqual(await empty.scan(), []);
  assert.equal(await empty.verifyChecksum(), true);
  await empty.close();

  const path = join(directory, 'special.acf');
  const rows = [
    { value: null, label: null },
    { value: NaN, label: null },
    { value: Infinity, label: null },
    { value: -Infinity, label: null },
    { value: -0, label: null },
    { value: 0, label: null },
  ];
  await writeColumnFile(path, [{ name: 'value', type: 'float64' }, { name: 'label', type: 'string' }], rows, {
    rowGroupSize: 5,
    bloomFilters: true,
  });
  const reader = await openColumnFile(path);
  t.after(() => reader.close());
  assert.deepEqual(await reader.scan(), rows);
  assert.equal(reader.rowGroups[0].columns.label.zoneMap.nullCount, reader.rowGroups[0].rowCount);
  assert.equal(reader.rowGroups[0].columns.value.zoneMap.hasNaN, true);
  assert.equal(reader.rowGroups[0].columns.value.zoneMap.min, -Infinity);
  assert.equal(reader.rowGroups[0].columns.value.zoneMap.max, Infinity);
  assert.deepEqual(await reader.scan({ predicate: { column: 'label', op: 'is null' } }), rows);
  assert.deepEqual(await reader.scan({ predicate: { value: NaN } }), []);
  assert.deepEqual(await reader.scan({ predicate: { value: -0 } }), rows.filter((row) => row.value === 0));
});

test('corrupted page payloads are rejected by CRC32C even when metadata is intact', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'corrupt-page.acf');
  await writeColumnFile(path, SCHEMA, mixedRows(300), { rowGroupSize: 100, pageSize: 50 });
  const reader = await openColumnFile(path);
  const handle = reader.pageHandles.find((page) => page.rowGroup === 1 && page.column === 'score');
  assert.ok(handle);
  const raw = await fs.readFile(path);
  raw[handle.offset + COLUMN_PAGE_HEADER_SIZE + 3] ^= 0x80;
  await fs.writeFile(path, raw);
  await assert.rejects(reader.verifyChecksum(), (error) => {
    assert.ok(error instanceof ColumnChecksumError);
    assert.equal(error.blockType, 'page');
    assert.equal(error.offset, handle.offset);
    assert.equal(error.rowGroup, 1);
    assert.equal(error.column, 'score');
    return true;
  });
  await reader.close();
  await assert.rejects(openColumnFile(path).then((corrupted) => corrupted.scan()), ColumnChecksumError);
});

test('predicate pruning avoids corrupted pages in irrelevant row groups', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'corrupt-skipped.acf');
  const rows = Array.from({ length: 200 }, (_unused, index) => ({ id: index }));
  await writeColumnFile(path, [{ name: 'id', type: 'int32' }], rows, { rowGroupSize: 100, pageSize: 100 });
  const reader = await openColumnFile(path);
  t.after(() => reader.close());
  const handle = reader.pageHandles.find((page) => page.rowGroup === 1);
  const raw = await fs.readFile(path);
  raw[handle.offset + COLUMN_PAGE_HEADER_SIZE] ^= 1;
  await fs.writeFile(path, raw);
  assert.deepEqual(await reader.scan({ predicate: { column: 'id', op: '<', value: 50 } }), rows.slice(0, 50));
  assert.equal(reader.lastScanStats.rowGroupsSkipped, 1);
  await assert.rejects(reader.verifyChecksum(), ColumnChecksumError);
});

test('footer and metadata corruption fail cleanly during open', async (t) => {
  const directory = await temporaryDirectory(t);
  const footerPath = join(directory, 'footer.acf');
  await writeColumnFile(footerPath, SCHEMA, mixedRows(2));
  const footerRaw = await fs.readFile(footerPath);
  footerRaw[footerRaw.length - 1] ^= 1;
  await fs.writeFile(footerPath, footerRaw);
  await assert.rejects(openColumnFile(footerPath), (error) => {
    assert.ok(error instanceof ColumnChecksumError);
    assert.equal(error.blockType, 'footer');
    return true;
  });

  const metadataPath = join(directory, 'metadata.acf');
  await writeColumnFile(metadataPath, SCHEMA, mixedRows(2));
  const metadataRaw = await fs.readFile(metadataPath);
  metadataRaw[metadataRaw.length - COLUMN_FILE_FOOTER_SIZE - 2] ^= 1;
  await fs.writeFile(metadataPath, metadataRaw);
  await assert.rejects(openColumnFile(metadataPath), (error) => {
    assert.ok(error instanceof ColumnChecksumError);
    assert.equal(error.blockType, 'metadata');
    return true;
  });

  const shortPath = join(directory, 'short.acf');
  await fs.writeFile(shortPath, Uint8Array.of(1, 2, 3));
  await assert.rejects(openColumnFile(shortPath), ColumnFileFormatError);
});

test('writer and reader validate inputs and close idempotently', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'lifecycle.acf');
  assert.throws(() => new ColumnFileWriter('', SCHEMA), TypeError);
  assert.throws(() => new ColumnFileWriter(path, []), TypeError);
  assert.throws(() => new ColumnFileWriter(path, SCHEMA, { rowGroupSize: 0 }), RangeError);
  assert.throws(() => new ColumnFileWriter(path, SCHEMA, { pageSize: -1 }), RangeError);
  assert.throws(() => new ColumnFileWriter(path, SCHEMA, { bloomFalsePositiveRate: 1 }), RangeError);
  const writer = new ColumnFileWriter(path, SCHEMA);
  writer.addRows(mixedRows(3));
  await writer.finish();
  assert.throws(() => writer.addRow(mixedRows(1)[0]), /finish/);
  const reader = await openColumnFile(path);
  await assert.rejects(reader.scan({ columns: ['missing'] }), /unknown column/);
  await assert.rejects(reader.scan({ predicate: { missing: 1 } }), /unknown predicate column/);
  await assert.rejects(reader.scan({ predicate: { column: 'id', op: 'wat', value: 1 } }), /unsupported predicate/);
  await assert.rejects(reader.scan({ offset: -1 }), RangeError);
  await assert.rejects(reader.readRowGroup(99), RangeError);
  await reader.close();
  await reader.close();
  assert.equal(reader.closed, true);
  await assert.rejects(reader.scan(), /closed/);
  await assert.rejects(reader.verifyChecksum(), /closed/);
  assert.deepEqual(await fs.readdir(directory), ['lifecycle.acf']);
});
