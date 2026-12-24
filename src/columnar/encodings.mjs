// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const COLUMN_MAGIC = Object.freeze([0x41, 0x47, 0x43, 0x45]);
const DELTA_MAGIC = Object.freeze([0x41, 0x47, 0x44, 0x42]);
const COLUMN_HEADER_SIZE = 24;
const DELTA_HEADER_SIZE = 24;
const MAX_UINT32 = 0xffffffff;
const MIN_INT32 = -0x80000000;
const MAX_INT32 = 0x7fffffff;

export const COLUMN_TYPES = Object.freeze(['int32', 'float64', 'string', 'bool']);
export const ENCODING_PLAIN = 'plain';
export const ENCODING_RLE = 'rle';
export const ENCODING_DICTIONARY = 'dictionary';
export const ENCODING_DELTA = 'delta';
export const COLUMN_CODEC_HEADER_SIZE = COLUMN_HEADER_SIZE;
export const DELTA_HEADER_BYTES = DELTA_HEADER_SIZE;
export const MAX_COLUMN_VALUES = 16 * 1024 * 1024;

const TYPE_IDS = Object.freeze({ int32: 1, float64: 2, string: 3, bool: 4 });
const TYPES_BY_ID = Object.freeze([null, 'int32', 'float64', 'string', 'bool']);
const ENCODING_IDS = Object.freeze({ plain: 1, rle: 2, dictionary: 3, delta: 4 });
const ENCODINGS_BY_ID = Object.freeze([null, 'plain', 'rle', 'dictionary', 'delta']);

/** @typedef {'int32'|'float64'|'string'|'bool'} ColumnType */
/** @typedef {'plain'|'rle'|'dictionary'|'delta'|'auto'} ColumnEncoding */
/** @typedef {{ dictionary: any[], indices: Uint32Array }} DictionaryEncoding */
/** @typedef {{ value: any, count: number }} Run */

/** @param {unknown} value @param {string} name @returns {asserts value is Uint8Array} */
function assertBytes(value, name) {
  if (!(value instanceof Uint8Array)) throw new TypeError(`${name} must be a Uint8Array or Buffer`);
}

/** @param {unknown} value @param {string} name @returns {any[]} */
function materialize(value, name) {
  if (value === null || value === undefined || typeof value === 'string'
    || typeof value[Symbol.iterator] !== 'function') {
    throw new TypeError(`${name} must be an iterable of values`);
  }
  const result = Array.from(value);
  if (result.length > MAX_UINT32) throw new RangeError(`${name} contains more than 2^32 - 1 values`);
  if (result.length > MAX_COLUMN_VALUES) throw new RangeError(`${name} exceeds the column value limit`);
  return result;
}

/** @param {unknown} value @param {string} name @returns {number} */
function decodedCount(value, name) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_UINT32) {
    throw new RangeError(`${name} must be an unsigned 32-bit integer`);
  }
  if (value > MAX_COLUMN_VALUES) throw new RangeError(`${name} exceeds the decoded value limit`);
  return value;
}

/** @param {unknown} value @returns {asserts value is ColumnType} */
function normalizeType(value) {
  if (typeof value !== 'string' || !Object.hasOwn(TYPE_IDS, value)) {
    throw new RangeError(`Unsupported column type: ${String(value)}`);
  }
}

/** @param {unknown} value @returns {asserts value is ColumnEncoding} */
function normalizeEncoding(value) {
  if (typeof value !== 'string' || !['auto', ...Object.keys(ENCODING_IDS)].includes(value)) {
    throw new RangeError(`Unsupported column encoding: ${String(value)}`);
  }
}

/** @param {any} value @param {ColumnType} type @returns {any} */
function validateValue(value, type) {
  if (value === null || value === undefined) return null;
  switch (type) {
    case 'int32':
      if (typeof value !== 'number' || !Number.isInteger(value)) throw new TypeError('int32 values must be integers or null');
      if (value < MIN_INT32 || value > MAX_INT32) throw new RangeError('int32 value is outside the signed 32-bit range');
      return value;
    case 'float64':
      if (typeof value !== 'number') throw new TypeError('float64 values must be numbers or null');
      return value;
    case 'string':
      if (typeof value !== 'string') throw new TypeError('string values must be strings or null');
      return value;
    case 'bool':
      if (typeof value !== 'boolean') throw new TypeError('bool values must be booleans or null');
      return value;
    default:
      throw new RangeError(`Unsupported column type: ${type}`);
  }
}

/** @param {Iterable<any>} values @param {ColumnType} type @returns {any[]} */
function normalizeValues(values, type) {
  const input = materialize(values, 'column values');
  for (let index = 0; index < input.length; index += 1) {
    input[index] = validateValue(input[index], type);
  }
  return input;
}

/** @param {Uint8Array[]} chunks @returns {Uint8Array} */
function concatenate(chunks) {
  const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
  if (!Number.isSafeInteger(length)) throw new RangeError('encoded output is too large');
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

/** @param {Uint8Array} bytes @param {number} offset @param {number} size */
function requireAvailable(bytes, offset, size) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0
    || offset > bytes.length - size) {
    throw new RangeError('truncated columnar encoding');
  }
}

/** @param {Uint8Array} bytes @param {number} offset @returns {DataView} */
function viewAt(bytes, offset = 0) {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, bytes.byteLength - offset);
}

/** @param {number} value @returns {number} */
export function bitWidth(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_UINT32) {
    throw new RangeError('bit-width value must be an unsigned 32-bit integer');
  }
  return value === 0 ? 0 : 32 - Math.clz32(value);
}

/**
 * Packs unsigned 32-bit integers least-significant bit first.
 * @param {Iterable<number>} values
 * @param {number} width
 * @returns {Uint8Array}
 */
export function bitPack(values, width) {
  const input = materialize(values, 'bit-pack values');
  if (!Number.isInteger(width) || width < 0 || width > 32) {
    throw new RangeError('bit width must be an integer between 0 and 32');
  }
  const bitLength = input.length * width;
  if (!Number.isSafeInteger(bitLength)) throw new RangeError('bit-pack output is too large');
  const output = new Uint8Array(Math.ceil(bitLength / 8));
  const limit = width === 32 ? 0x100000000 : 2 ** width;
  let buffered = 0;
  let bufferedBits = 0;
  let offset = 0;
  for (const value of input) {
    if (!Number.isInteger(value) || value < 0 || value >= limit) {
      throw new RangeError(`value ${String(value)} does not fit in ${width} bits`);
    }
    buffered += value * 2 ** bufferedBits;
    bufferedBits += width;
    while (bufferedBits >= 8) {
      output[offset] = buffered & 0xff;
      offset += 1;
      buffered = Math.floor(buffered / 256);
      bufferedBits -= 8;
    }
  }
  if (bufferedBits > 0) output[offset] = buffered;
  return output;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} count
 * @param {number} width
 * @returns {Uint32Array}
 */
export function bitUnpack(bytes, count, width) {
  assertBytes(bytes, 'bit-packed input');
  decodedCount(count, 'bit-pack count');
  if (!Number.isInteger(width) || width < 0 || width > 32) {
    throw new RangeError('bit width must be an integer between 0 and 32');
  }
  const bitLength = count * width;
  if (!Number.isSafeInteger(bitLength) || bytes.length !== Math.ceil(bitLength / 8)) {
    throw new RangeError('bit-packed input length does not match count and width');
  }
  if ((bitLength & 7) !== 0 && bytes.length > 0
    && (bytes.at(-1) & ~((1 << (bitLength & 7)) - 1)) !== 0) {
    throw new RangeError('bit-packed input has non-zero padding bits');
  }
  const output = new Uint32Array(count);
  let buffered = 0;
  let bufferedBits = 0;
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    while (bufferedBits < width) {
      buffered += bytes[offset] * 2 ** bufferedBits;
      offset += 1;
      bufferedBits += 8;
    }
    output[index] = buffered % 2 ** width;
    buffered = Math.floor(buffered / 2 ** width);
    bufferedBits -= width;
  }
  return output;
}

/** @param {number[]} values @param {bigint} minimum @param {number} width @returns {Uint8Array} */
function packDeltaValues(values, minimum, width) {
  const output = new Uint8Array(Math.ceil((values.length - 1) * width / 8));
  let position = 0;
  let previous = BigInt(values[0]);
  for (let index = 1; index < values.length; index += 1) {
    const current = BigInt(values[index]);
    const value = Number(current - previous - minimum);
    previous = current;
    if (!Number.isSafeInteger(value) || value < 0 || (width < 53 && value >= 2 ** width)) {
      throw new RangeError('integer does not fit in the delta bit width');
    }
    for (let bit = 0; bit < width; bit += 1) {
      if (Math.floor(value / 2 ** bit) % 2 === 1) output[position >>> 3] |= 1 << (position & 7);
      position += 1;
    }
  }
  return output;
}

/** @param {Uint8Array} bytes @param {number} count @param {number} width @param {number} first @param {bigint} minimum @returns {number[]} */
function unpackDeltaValues(bytes, count, width, first, minimum) {
  if (bytes.length !== Math.ceil((count - 1) * width / 8)) throw new RangeError('delta bit stream length mismatch');
  if ((((count - 1) * width) & 7) !== 0 && bytes.length > 0
    && (bytes.at(-1) & ~((1 << (((count - 1) * width) & 7)) - 1)) !== 0) {
    throw new RangeError('delta bit stream has non-zero padding bits');
  }
  const output = new Array(count);
  output[0] = first;
  let previous = BigInt(first);
  let position = 0;
  for (let index = 1; index < count; index += 1) {
    let adjusted = 0;
    for (let bit = 0; bit < width; bit += 1) {
      if ((bytes[position >>> 3] & (1 << (position & 7))) !== 0) adjusted += 2 ** bit;
      position += 1;
    }
    const current = previous + minimum + BigInt(adjusted);
    if (current < BigInt(MIN_INT32) || current > BigInt(MAX_INT32)) throw new RangeError('decoded delta value exceeds int32 range');
    output[index] = Number(current);
    previous = current;
  }
  return output;
}

/**
 * Validity bits are one for present values and zero for null or undefined.
 * @param {Iterable<any>} values
 * @returns {Uint8Array}
 */
/** @param {ArrayLike<any>} input @returns {Uint8Array} */
function validityBytes(input) {
  const output = new Uint8Array(Math.ceil(input.length / 8));
  for (let index = 0; index < input.length; index += 1) {
    if (input[index] !== null && input[index] !== undefined) {
      output[index >>> 3] |= 1 << (index & 7);
    }
  }
  return output;
}

/**
 * @param {Iterable<any>} values
 * @returns {Uint8Array}
 */
export function encodeValidityBitmap(values) {
  return validityBytes(materialize(values, 'validity values'));
}

/**
 * @param {Uint8Array} bytes
 * @param {number} count
 * @returns {Uint8Array} One byte per row, containing zero or one.
 */
export function decodeValidityBitmap(bytes, count) {
  assertBytes(bytes, 'validity bitmap');
  decodedCount(count, 'validity count');
  if (bytes.length !== Math.ceil(count / 8)) throw new RangeError('validity bitmap length does not match its row count');
  if ((count & 7) !== 0 && bytes.length > 0
    && (bytes.at(-1) & ~((1 << (count & 7)) - 1)) !== 0) {
    throw new RangeError('validity bitmap has non-zero padding bits');
  }
  const output = new Uint8Array(count);
  for (let index = 0; index < count; index += 1) {
    output[index] = (bytes[index >>> 3] >>> (index & 7)) & 1;
  }
  return output;
}

export const encodeNullValidityBitmap = encodeValidityBitmap;
export const decodeNullValidityBitmap = decodeValidityBitmap;
export const encodeNullBitmap = encodeValidityBitmap;
export const decodeNullBitmap = decodeValidityBitmap;

/** @param {any} value @returns {any} */
function dictionaryKey(value) {
  if (value === null) return 'null:';
  if (value === undefined) return 'undefined:';
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'number:NaN';
    if (Object.is(value, -0)) return 'number:-0';
    return `number:${value}`;
  }
  return `${typeof value}:${String(value)}`;
}

/**
 * @param {Iterable<any>} values
 * @returns {DictionaryEncoding}
 */
export function dictionaryEncode(values) {
  const input = materialize(values, 'dictionary values');
  const dictionary = [];
  const indices = new Uint32Array(input.length);
  const positions = new Map();
  for (let index = 0; index < input.length; index += 1) {
    const value = input[index];
    if (value !== null && !['string', 'number', 'boolean', 'bigint', 'undefined'].includes(typeof value)) {
      throw new TypeError('dictionary values must be primitive');
    }
    const key = dictionaryKey(value);
    let position = positions.get(key);
    if (position === undefined) {
      if (dictionary.length === MAX_UINT32) throw new RangeError('dictionary contains too many values');
      position = dictionary.length;
      positions.set(key, position);
      dictionary.push(value);
    }
    indices[index] = position;
  }
  return { dictionary, indices };
}

/**
 * @param {DictionaryEncoding} encoded
 * @returns {any[]}
 */
export function dictionaryDecode(encoded) {
  if (encoded === null || typeof encoded !== 'object' || !Array.isArray(encoded.dictionary)
    || !(encoded.indices instanceof Uint32Array)) {
    throw new TypeError('dictionary encoding must contain a dictionary array and Uint32Array indices');
  }
  decodedCount(encoded.indices.length, 'dictionary value count');
  const output = new Array(encoded.indices.length);
  for (let index = 0; index < output.length; index += 1) {
    const position = encoded.indices[index];
    if (position >= encoded.dictionary.length) throw new RangeError('dictionary index is out of range');
    output[index] = encoded.dictionary[position];
  }
  return output;
}

export const encodeDictionary = dictionaryEncode;
export const decodeDictionary = dictionaryDecode;

/**
 * @param {Iterable<any>} values
 * @returns {Run[]}
 */
export function rleEncode(values) {
  const input = materialize(values, 'RLE values');
  /** @type {Run[]} */
  const runs = [];
  for (const value of input) {
    const previous = runs.at(-1);
    if (previous !== undefined && (Object.is(previous.value, value)
      || (typeof previous.value === 'number' && typeof value === 'number'
        && Number.isNaN(previous.value) && Number.isNaN(value)))) {
      previous.count += 1;
    } else {
      runs.push({ value, count: 1 });
    }
  }
  return runs;
}

/**
 * @param {Iterable<Run|readonly [any, number]>} runs
 * @returns {any[]}
 */
export function rleDecode(runs) {
  if (runs === null || runs === undefined || typeof runs[Symbol.iterator] !== 'function') {
    throw new TypeError('RLE runs must be iterable');
  }
  const output = [];
  let expectedCount = 0;
  for (const run of runs) {
    const value = Array.isArray(run) ? run[0] : run?.value;
    const count = Array.isArray(run) ? run[1] : run?.count;
    if (!Number.isSafeInteger(count) || count < 1) throw new RangeError('RLE run counts must be positive safe integers');
    expectedCount += count;
    if (!Number.isSafeInteger(expectedCount) || expectedCount > MAX_COLUMN_VALUES) {
      throw new RangeError('RLE output exceeds the decoded value limit');
    }
    for (let index = 0; index < count; index += 1) output.push(value);
  }
  return output;
}

export const encodeRLE = rleEncode;
export const decodeRLE = rleDecode;
export const encodeRunLength = rleEncode;
export const decodeRunLength = rleDecode;

/**
 * @param {Iterable<number>} values
 * @returns {Uint8Array}
 */
export function deltaEncode(values) {
  const input = materialize(values, 'delta values');
  let hasNull = false;
  for (let index = 0; index < input.length; index += 1) {
    input[index] = validateValue(input[index], 'int32');
    if (input[index] === null) hasNull = true;
  }
  if (hasNull) throw new TypeError('delta encoding does not accept null values');
  if (input.length === 0) {
    const empty = new Uint8Array(DELTA_HEADER_SIZE);
    empty.set(DELTA_MAGIC, 0);
    empty[4] = 1;
    return empty;
  }
  let minimum = 0n;
  let maximum = 0n;
  let previous = BigInt(input[0]);
  for (let index = 1; index < input.length; index += 1) {
    const current = BigInt(input[index]);
    const delta = current - previous;
    if (index === 1 || delta < minimum) minimum = delta;
    if (index === 1 || delta > maximum) maximum = delta;
    previous = current;
  }
  const adjustedMaximum = maximum - minimum;
  const width = adjustedMaximum === 0n ? 0 : adjustedMaximum.toString(2).length;
  const packed = packDeltaValues(input, minimum, width);
  const output = new Uint8Array(DELTA_HEADER_SIZE + packed.length);
  output.set(DELTA_MAGIC, 0);
  output[4] = 1;
  output[5] = width;
  const view = viewAt(output);
  view.setUint32(8, input.length, true);
  view.setInt32(12, input[0], true);
  view.setBigInt64(16, minimum, true);
  output.set(packed, DELTA_HEADER_SIZE);
  return output;
}

/**
 * @param {Uint8Array} bytes
 * @returns {number[]}
 */
export function deltaDecode(bytes) {
  assertBytes(bytes, 'delta input');
  requireAvailable(bytes, 0, DELTA_HEADER_SIZE);
  for (let index = 0; index < DELTA_MAGIC.length; index += 1) {
    if (bytes[index] !== DELTA_MAGIC[index]) throw new RangeError('invalid delta encoding magic');
  }
  if (bytes[4] !== 1 || bytes[6] !== 0 || bytes[7] !== 0) throw new RangeError('unsupported delta encoding version or flags');
  const width = bytes[5];
  if (width > 53) throw new RangeError('invalid delta bit width');
  const view = viewAt(bytes);
  const count = decodedCount(view.getUint32(8, true), 'delta value count');
  const first = view.getInt32(12, true);
  const minimum = view.getBigInt64(16, true);
  if (count === 0 && (first !== 0 || minimum !== 0n || width !== 0)) {
    throw new RangeError('empty delta stream must have zero bounds and width');
  }
  if (count === 1 && width !== 0) throw new RangeError('single-value delta stream must have zero width');
  const packedLength = Math.ceil(Math.max(0, count - 1) * width / 8);
  if (bytes.length !== DELTA_HEADER_SIZE + packedLength) throw new RangeError('delta stream length mismatch');
  if (count === 0) return [];
  return unpackDeltaValues(bytes.subarray(DELTA_HEADER_SIZE), count, width, first, minimum);
}

export const encodeDelta = deltaEncode;
export const decodeDelta = deltaDecode;
export const deltaBinaryPack = deltaEncode;
export const deltaBinaryUnpack = deltaDecode;
export const encodeDeltaBinary = deltaEncode;
export const decodeDeltaBinary = deltaDecode;

/** @param {any} value @param {ColumnType} type @returns {Uint8Array} */
function encodeScalar(value, type) {
  switch (type) {
    case 'int32': {
      const output = new Uint8Array(4);
      viewAt(output).setInt32(0, value, true);
      return output;
    }
    case 'float64': {
      const output = new Uint8Array(8);
      viewAt(output).setFloat64(0, value, true);
      return output;
    }
    case 'string': {
      const encoded = textEncoder.encode(value);
      if (encoded.length > MAX_UINT32) throw new RangeError('string value is too large');
      const output = new Uint8Array(4 + encoded.length);
      viewAt(output).setUint32(0, encoded.length, true);
      output.set(encoded, 4);
      return output;
    }
    case 'bool':
      return Uint8Array.of(value ? 1 : 0);
    default:
      throw new RangeError(`Unsupported column type: ${type}`);
  }
}

/** @param {Uint8Array} bytes @param {number} offset @param {ColumnType} type @returns {{value:any, offset:number}} */
function decodeScalar(bytes, offset, type) {
  switch (type) {
    case 'int32':
      requireAvailable(bytes, offset, 4);
      return { value: viewAt(bytes, offset).getInt32(0, true), offset: offset + 4 };
    case 'float64':
      requireAvailable(bytes, offset, 8);
      return { value: viewAt(bytes, offset).getFloat64(0, true), offset: offset + 8 };
    case 'string': {
      requireAvailable(bytes, offset, 4);
      const length = viewAt(bytes, offset).getUint32(0, true);
      requireAvailable(bytes, offset + 4, length);
      try {
        return { value: textDecoder.decode(bytes.subarray(offset + 4, offset + 4 + length)), offset: offset + 4 + length };
      } catch (error) {
        throw new RangeError('string column contains invalid UTF-8', { cause: error });
      }
    }
    case 'bool':
      requireAvailable(bytes, offset, 1);
      if (bytes[offset] > 1) throw new RangeError('boolean value must be encoded as zero or one');
      return { value: bytes[offset] === 1, offset: offset + 1 };
    default:
      throw new RangeError(`Unsupported column type: ${type}`);
  }
}

/** @param {any[]} values @param {ColumnType} type @returns {Uint8Array} */
function plainEncode(values, type) {
  if (type === 'bool') return bitPack(values.map(Number), 1);
  return concatenate(values.map((value) => encodeScalar(value, type)));
}

/** @param {Uint8Array} bytes @param {number} count @param {ColumnType} type @returns {any[]} */
function plainDecode(bytes, count, type) {
  if (type === 'bool') return Array.from(bitUnpack(bytes, count, 1), Boolean);
  if (type === 'int32' && bytes.length !== count * 4
    || type === 'float64' && bytes.length !== count * 8
    || type === 'string' && count > Math.floor(bytes.length / 4)) {
    throw new RangeError('plain column payload length does not match its value count');
  }
  const output = new Array(count);
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    const decoded = decodeScalar(bytes, offset, type);
    output[index] = decoded.value;
    offset = decoded.offset;
  }
  if (offset !== bytes.length) throw new RangeError('trailing bytes after plain column payload');
  return output;
}

/** @param {any[]} values @param {ColumnType} type @returns {Uint8Array} */
function binaryRleEncode(values, type) {
  const runs = rleEncode(values);
  const chunks = [new Uint8Array(4)];
  viewAt(chunks[0]).setUint32(0, runs.length, true);
  for (const run of runs) {
    chunks.push(encodeScalar(run.value, type));
    const count = new Uint8Array(4);
    viewAt(count).setUint32(0, run.count, true);
    chunks.push(count);
  }
  return concatenate(chunks);
}

/** @param {Uint8Array} bytes @param {number} count @param {ColumnType} type @returns {any[]} */
function binaryRleDecode(bytes, count, type) {
  requireAvailable(bytes, 0, 4);
  const runCount = viewAt(bytes).getUint32(0, true);
  if (runCount > count) throw new RangeError('RLE run count exceeds value count');
  if ((count === 0) !== (runCount === 0)) throw new RangeError('RLE run count does not match value count');
  const output = new Array(count);
  let inputOffset = 4;
  let outputOffset = 0;
  for (let run = 0; run < runCount; run += 1) {
    const decoded = decodeScalar(bytes, inputOffset, type);
    inputOffset = decoded.offset;
    requireAvailable(bytes, inputOffset, 4);
    const length = viewAt(bytes, inputOffset).getUint32(0, true);
    inputOffset += 4;
    if (length < 1 || length > count - outputOffset) throw new RangeError('invalid RLE run length');
    output.fill(decoded.value, outputOffset, outputOffset + length);
    outputOffset += length;
  }
  if (inputOffset !== bytes.length || outputOffset !== count) throw new RangeError('RLE payload length mismatch');
  return output;
}

/** @param {any[]} values @param {ColumnType} type @returns {Uint8Array} */
function binaryDictionaryEncode(values, type) {
  const { dictionary, indices } = dictionaryEncode(values);
  const width = bitWidth(Math.max(0, dictionary.length - 1));
  const count = new Uint8Array(5);
  viewAt(count).setUint32(0, dictionary.length, true);
  count[4] = width;
  const chunks = new Array(dictionary.length + 2);
  chunks[0] = count;
  for (let index = 0; index < dictionary.length; index += 1) chunks[index + 1] = encodeScalar(dictionary[index], type);
  chunks[dictionary.length + 1] = bitPack(indices, width);
  return concatenate(chunks);
}

/** @param {Uint8Array} bytes @param {number} count @param {ColumnType} type @returns {any[]} */
function binaryDictionaryDecode(bytes, count, type) {
  requireAvailable(bytes, 0, 5);
  const dictionaryCount = viewAt(bytes).getUint32(0, true);
  const width = bytes[4];
  if (width > 32 || width !== bitWidth(Math.max(0, dictionaryCount - 1))) {
    throw new RangeError('invalid dictionary bit width');
  }
  if ((count === 0) !== (dictionaryCount === 0) || dictionaryCount > count) {
    throw new RangeError('dictionary size does not match value count');
  }
  const dictionary = new Array(dictionaryCount);
  let offset = 5;
  for (let index = 0; index < dictionaryCount; index += 1) {
    const decoded = decodeScalar(bytes, offset, type);
    dictionary[index] = decoded.value;
    offset = decoded.offset;
  }
  const packedLength = Math.ceil(count * width / 8);
  requireAvailable(bytes, offset, packedLength);
  if (offset + packedLength !== bytes.length) throw new RangeError('dictionary payload length mismatch');
  const indices = bitUnpack(bytes.subarray(offset), count, width);
  const output = new Array(count);
  for (let index = 0; index < count; index += 1) {
    if (indices[index] >= dictionaryCount) throw new RangeError('dictionary index is out of range');
    output[index] = dictionary[indices[index]];
  }
  return output;
}

/** @param {any[]} values @param {ColumnType} type @param {Exclude<ColumnEncoding,'auto'>} encoding @returns {Uint8Array} */
function encodePayload(values, type, encoding) {
  switch (encoding) {
    case 'plain': return plainEncode(values, type);
    case 'rle': return binaryRleEncode(values, type);
    case 'dictionary': return binaryDictionaryEncode(values, type);
    case 'delta':
      if (type !== 'int32') throw new RangeError('delta encoding is only supported for int32 columns');
      return deltaEncode(values);
    default: throw new RangeError(`Unsupported column encoding: ${encoding}`);
  }
}

/** @param {Uint8Array} bytes @param {number} count @param {ColumnType} type @param {Exclude<ColumnEncoding,'auto'>} encoding @returns {any[]} */
function decodePayload(bytes, count, type, encoding) {
  let values;
  switch (encoding) {
    case 'plain': values = plainDecode(bytes, count, type); break;
    case 'rle': values = binaryRleDecode(bytes, count, type); break;
    case 'dictionary': values = binaryDictionaryDecode(bytes, count, type); break;
    case 'delta':
      if (type !== 'int32') throw new RangeError('delta encoding is only supported for int32 columns');
      values = deltaDecode(bytes);
      break;
    default: throw new RangeError(`Unsupported column encoding: ${encoding}`);
  }
  if (values.length !== count) throw new RangeError('decoded value count does not match the column header');
  return values;
}

/**
 * Encodes a complete nullable column. Automatic selection picks the smallest
 * payload among plain, RLE, dictionary, and (for int32) delta-binary packing.
 * @param {Iterable<any>} values
 * @param {ColumnType} type
 * @param {{encoding?:ColumnEncoding}|ColumnEncoding} [options={}]
 * @returns {Uint8Array}
 */
export function encodeColumn(values, type, options = {}) {
  normalizeType(type);
  if (typeof options === 'string') options = { encoding: options };
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('column encoding options must be an object or encoding name');
  }
  const requested = options.encoding ?? 'auto';
  normalizeEncoding(requested);
  const normalized = normalizeValues(values, type);
  const present = normalized.includes(null) ? normalized.filter((value) => value !== null) : normalized;
  const validity = validityBytes(normalized);
  let encoding = requested;
  let payload;
  if (requested === 'auto') {
    const candidates = ['rle', 'dictionary', 'plain'];
    if (type === 'int32') candidates.splice(2, 0, 'delta');
    for (const candidate of candidates) {
      const encoded = encodePayload(present, type, candidate);
      if (payload === undefined || encoded.length < payload.length) {
        encoding = candidate;
        payload = encoded;
      }
    }
  } else {
    payload = encodePayload(present, type, requested);
  }
  const output = new Uint8Array(COLUMN_HEADER_SIZE + validity.length + payload.length);
  output.set(COLUMN_MAGIC, 0);
  output[4] = 1;
  output[5] = TYPE_IDS[type];
  output[6] = ENCODING_IDS[encoding];
  const view = viewAt(output);
  view.setUint32(8, normalized.length, true);
  view.setUint32(12, present.length, true);
  view.setUint32(16, validity.length, true);
  view.setUint32(20, payload.length, true);
  output.set(validity, COLUMN_HEADER_SIZE);
  output.set(payload, COLUMN_HEADER_SIZE + validity.length);
  return output;
}

/**
 * @param {Uint8Array} bytes
 * @param {ColumnType} [expectedType]
 * @returns {any[]}
 */
export function decodeColumn(bytes, expectedType = undefined) {
  assertBytes(bytes, 'encoded column');
  requireAvailable(bytes, 0, COLUMN_HEADER_SIZE);
  for (let index = 0; index < COLUMN_MAGIC.length; index += 1) {
    if (bytes[index] !== COLUMN_MAGIC[index]) throw new RangeError('invalid column encoding magic');
  }
  if (bytes[4] !== 1 || bytes[7] !== 0) throw new RangeError('unsupported column encoding version or flags');
  const type = TYPES_BY_ID[bytes[5]];
  const encoding = ENCODINGS_BY_ID[bytes[6]];
  if (type === undefined || encoding === undefined) throw new RangeError('unknown column type or encoding identifier');
  if (expectedType !== undefined) {
    normalizeType(expectedType);
    if (type !== expectedType) throw new RangeError(`column type mismatch: expected ${expectedType}, found ${type}`);
  }
  const view = viewAt(bytes);
  const count = decodedCount(view.getUint32(8, true), 'column value count');
  const presentCount = view.getUint32(12, true);
  const validityLength = view.getUint32(16, true);
  const payloadLength = view.getUint32(20, true);
  if (presentCount > count || validityLength !== Math.ceil(count / 8)
    || bytes.length !== COLUMN_HEADER_SIZE + validityLength + payloadLength) {
    throw new RangeError('column header lengths are inconsistent');
  }
  const validity = decodeValidityBitmap(bytes.subarray(COLUMN_HEADER_SIZE, COLUMN_HEADER_SIZE + validityLength), count);
  let actualPresent = 0;
  for (const bit of validity) actualPresent += bit;
  if (actualPresent !== presentCount) throw new RangeError('validity bitmap does not match the non-null count');
  const present = decodePayload(
    bytes.subarray(COLUMN_HEADER_SIZE + validityLength),
    presentCount,
    type,
    encoding,
  );
  const output = new Array(count);
  let presentOffset = 0;
  for (let index = 0; index < count; index += 1) {
    output[index] = validity[index] === 1 ? present[presentOffset++] : null;
  }
  return output;
}

export const encodeValues = encodeColumn;
export const decodeValues = decodeColumn;
export const encodeInt32 = (values, options = {}) => encodeColumn(values, 'int32', options);
export const decodeInt32 = (bytes) => decodeColumn(bytes, 'int32');
export const encodeFloat64 = (values, options = {}) => encodeColumn(values, 'float64', options);
export const decodeFloat64 = (bytes) => decodeColumn(bytes, 'float64');
export const encodeString = (values, options = {}) => encodeColumn(values, 'string', options);
export const decodeString = (bytes) => decodeColumn(bytes, 'string');
export const encodeBool = (values, options = {}) => encodeColumn(values, 'bool', options);
export const decodeBool = (bytes) => decodeColumn(bytes, 'bool');

export const Int32Codec = Object.freeze({ type: 'int32', encode: encodeInt32, decode: decodeInt32 });
export const Float64Codec = Object.freeze({ type: 'float64', encode: encodeFloat64, decode: decodeFloat64 });
export const StringCodec = Object.freeze({ type: 'string', encode: encodeString, decode: decodeString });
export const BoolCodec = Object.freeze({ type: 'bool', encode: encodeBool, decode: decodeBool });
export const COLUMN_CODECS = Object.freeze({
  int32: Int32Codec,
  float64: Float64Codec,
  string: StringCodec,
  bool: BoolCodec,
});
