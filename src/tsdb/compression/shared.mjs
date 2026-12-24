// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
export const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
export const MAX_DECODED_VALUES = 16 * 1024 * 1024;

/** @param {unknown} value @param {string} name @returns {number} */
export function validateDecodedCount(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
  if (value > MAX_DECODED_VALUES) throw new RangeError(`${name} exceeds the decoded value limit`);
  return value;
}

/** @typedef {number | bigint} Timestamp */
/** @typedef {{ timestamp: Timestamp, value: number }} Sample */
/** @typedef {{ timestamp: Timestamp, value: number } | { ts: Timestamp, value: number } | readonly [Timestamp, number]} SampleInput */

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {asserts value is Uint8Array}
 */
export function assertBytes(value, name = 'input') {
  if (!(value instanceof Uint8Array)) {
    throw new TypeError(`${name} must be a Uint8Array or Buffer`);
  }
}

/**
 * Validates a timestamp without converting safe integers to BigInt.
 *
 * @param {unknown} value
 * @returns {Timestamp}
 */
export function validateTimestamp(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError('numeric timestamps must be safe integers');
    }
    return value;
  }
  if (typeof value !== 'bigint') {
    throw new TypeError('timestamp must be a safe integer or bigint');
  }
  if (BigInt.asIntN(64, value) !== value) {
    throw new RangeError('timestamp must fit in a signed 64-bit integer');
  }
  return value;
}

/**
 * @param {unknown} value
 * @returns {bigint}
 */
export function normalizeTimestamp(value) {
  return BigInt(validateTimestamp(value));
}

/** @param {bigint} value @returns {bigint} */
export function wrapInt64(value) {
  return BigInt.asIntN(64, value);
}

/**
 * @param {bigint} value
 * @param {boolean} useBigInt
 * @returns {Timestamp}
 */
export function outputTimestamp(value, useBigInt) {
  return useBigInt ? value : Number(value);
}

/**
 * @param {unknown} value
 * @param {bigint} [maximum]
 * @returns {bigint}
 */
export function normalizeUnsigned(value, maximum = undefined) {
  let normalized;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError('unsigned integer must be a non-negative safe integer');
    }
    normalized = BigInt(value);
  } else if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new RangeError('unsigned integer must be non-negative');
    }
    normalized = value;
  } else {
    throw new TypeError('unsigned integer must be a number or bigint');
  }
  if (maximum !== undefined && normalized > maximum) {
    throw new RangeError('unsigned integer exceeds the configured maximum');
  }
  return normalized;
}

/** @param {bigint} value @returns {number | bigint} */
export function outputUnsigned(value) {
  return value <= MAX_SAFE_BIGINT ? Number(value) : value;
}
