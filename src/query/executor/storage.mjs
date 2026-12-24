// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { isNull, QueryExecutionError, SQL_PREFIX } from './shared.mjs';

/** @param {Uint8Array} prefix @returns {Uint8Array|undefined} */
export function prefixEnd(prefix) {
  const result = Uint8Array.from(prefix);
  for (let index = result.length - 1; index >= 0; index -= 1) {
    if (result[index] !== 0xff) {
      result[index] += 1;
      return result.slice(0, index + 1);
    }
  }
  return undefined;
}

/** @param {any} value @returns {Uint8Array} */
export function encodeKeyPart(value) {
  if (isNull(value)) return Uint8Array.of(0);
  if (typeof value === 'boolean') return Uint8Array.of(1, value ? 1 : 0);
  if (typeof value === 'number' || typeof value === 'bigint') {
    if (typeof value === 'bigint' && !Number.isSafeInteger(Number(value))) {
      throw new QueryExecutionError('Bigint primary and index keys must fit the safe-integer range');
    }
    const number = Number(value);
    if (!Number.isFinite(number)) throw new QueryExecutionError('Primary and index keys must be finite numbers');
    const bytes = new Uint8Array(9);
    bytes[0] = 2;
    const view = new DataView(bytes.buffer);
    view.setFloat64(1, number, false);
    if (number < 0 || Object.is(number, -0)) {
      for (let index = 1; index < 9; index += 1) bytes[index] = ~bytes[index];
    } else bytes[1] ^= 0x80;
    return bytes;
  }
  const text = String(value);
  const encoded = new TextEncoder().encode(text);
  const bytes = [3];
  for (const byte of encoded) {
    if (byte === 0) bytes.push(0, 255);
    else bytes.push(byte);
  }
  bytes.push(0);
  return Uint8Array.from(bytes);
}

/** @param {any[]} values @returns {Buffer} */
export function encodeKey(values) {
  return Buffer.concat(values.map((value) => Buffer.from(encodeKeyPart(value))));
}

/** @param {object} schema @returns {string} */
export function serializeSchema(schema) {
  return JSON.stringify(schema, (_key, value) => typeof value === 'bigint'
    ? { type: 'BigInt', value: String(value) }
    : value);
}

/** @param {Uint8Array} bytes @returns {any} */
export function parseSchema(bytes) {
  return JSON.parse(bytes.toString('utf8'), (_key, value) => (
    value?.type === 'BigInt' && typeof value.value === 'string' && Object.keys(value).length === 2
      ? BigInt(value.value)
      : value
  ));
}

/** @param {string} key @returns {string} */
export function schemaKey(key) { return `${SQL_PREFIX}schema:${key}`; }
/** @param {string} key @returns {string} */
export function rowPrefix(key) { return `${SQL_PREFIX}table:${encodeURIComponent(key)}:row:`; }
/** @param {string} key @param {string} index @returns {string} */
export function indexPrefix(key, index) { return `${SQL_PREFIX}table:${encodeURIComponent(key)}:index:${encodeURIComponent(index)}:`; }

const STORE_MUTATIONS = new WeakMap();

/** @param {object} store @param {() => Promise<any>} operation @returns {Promise<any>} */
export function serializeStoreMutation(store, operation) {
  const previous = STORE_MUTATIONS.get(store) ?? Promise.resolve();
  const result = previous.catch(() => undefined).then(operation);
  const tail = result.catch(() => undefined);
  STORE_MUTATIONS.set(store, tail);
  void tail.then(() => {
    if (STORE_MUTATIONS.get(store) === tail) STORE_MUTATIONS.delete(store);
  });
  return result;
}
