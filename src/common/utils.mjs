// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';

/**
 * Validates that a value is a non-null, non-array plain-ish object suitable for options.
 * @param {unknown} value Value to validate.
 * @param {string} name Label used in the `TypeError` message.
 * @returns {void}
 */
export function assertOptions(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/**
 * Converts a UTF-8 string, Buffer, or Uint8Array into a new Buffer copy.
 * @param {string | Uint8Array} value Value to convert.
 * @param {string} name Label used in the `TypeError` message.
 * @returns {Buffer}
 */
export function toBytes(value, name) {
  if (typeof value === 'string') {
    return Buffer.from(value);
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }
  throw new TypeError(`${name} must be a string, Buffer, or Uint8Array`);
}

/**
 * Flushes a directory handle to persist rename/create metadata where supported.
 * Platforms that cannot fsync directories (`EPERM`, `EINVAL`, `EISDIR`, `ENOTSUP`) are tolerated.
 * @param {string} directory Directory path to sync.
 * @returns {Promise<void>}
 */
export async function syncDirectory(directory) {
  let handle;
  try {
    handle = await fs.open(directory, 'r');
    await handle.sync();
  } catch (error) {
    if (!['EPERM', 'EINVAL', 'EISDIR', 'ENOTSUP'].includes(error?.code)) {
      throw error;
    }
  } finally {
    await handle?.close();
  }
}
