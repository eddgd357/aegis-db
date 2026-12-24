// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { EnvelopeCrypto } from '../security/envelope-crypto.mjs';
import { crc32c } from '../storage/crc32.mjs';
import { syncDirectory } from '../common/utils.mjs';

export const BACKUP_FORMAT = 'aegis-db-backup';
export const BACKUP_VERSION = 1;
export const BACKUP_MANIFEST = 'backup-manifest.json';

/** @typedef {import('../storage/lsm-store.mjs').LSMStore} LSMStore */
/** @typedef {import('../tsdb/tsdb.mjs').TSDB} TSDB */

/**
 * @typedef {object} BackupFileEntry
 * @property {string} path Destination-relative plaintext path.
 * @property {string} archive Backup-relative archived payload path.
 * @property {'replace' | 'append'} mode Replay operation.
 * @property {number} offset Plaintext offset at which the payload is written.
 * @property {number} size Resulting plaintext file size.
 * @property {number} bytes Archived plaintext payload size.
 * @property {number} storedSize Archived file size after optional encryption.
 * @property {string} sha256 SHA-256 of the archived plaintext payload.
 * @property {string} crc32c CRC32C of the archived plaintext payload.
 * @property {string} fileSha256 SHA-256 of the complete resulting plaintext file.
 * @property {string} fileCrc32c CRC32C of the complete resulting plaintext file.
 * @property {string} storedSha256 SHA-256 of the archived bytes on disk.
 * @property {string} storedCrc32c CRC32C of the archived bytes on disk.
 */

export class BackupIntegrityError extends Error {
  /** @param {string} message @param {{ cause?: unknown, issues?: string[] }} [options] */
  constructor(message, options = {}) {
    super(message, { cause: options.cause });
    this.name = 'BackupIntegrityError';
    this.code = 'BACKUP_INTEGRITY_ERROR';
    this.issues = options.issues ?? [message];
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is Record<string, any>} */
function assertObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is string} */
function assertPath(value, name) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is number} */
function assertSize(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is string} */
function assertHex(value, name, length) {
  const pattern = new RegExp(`^[0-9a-f]{${length}}$`, 'u');
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new TypeError(`${name} must be ${length} lowercase hexadecimal characters`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is string} */
function safeRelativePath(value, name) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\\')
    || value.startsWith('/') || /^[A-Za-z]:/u.test(value)) {
    throw new TypeError(`${name} must be a portable relative path`);
  }
  const parts = value.split('/');
  if (parts.some((part) => part.length === 0 || part === '.' || part === '..')) {
    throw new TypeError(`${name} contains an invalid path segment`);
  }
  if (value === BACKUP_MANIFEST) throw new RangeError(`${name} cannot name the backup manifest`);
  return value;
}

/** @param {string} root @param {string} path */
function archivedPath(root, path) {
  safeRelativePath(path, 'archive path');
  return join(root, ...path.split('/'));
}

/** @param {Uint8Array} bytes */
function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** @param {Uint8Array} bytes */
function crcHex(bytes) {
  return crc32c(bytes).toString(16).padStart(8, '0');
}

/** @param {Uint8Array} bytes */
function checksums(bytes) {
  return { sha256: sha256(bytes), crc32c: crcHex(bytes) };
}

/** @param {string} path @param {Uint8Array | string} data */
async function atomicWrite(path, data) {
  await fs.mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await fs.open(temporary, 'wx');
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temporary, path);
    await syncDirectory(dirname(path));
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** @param {string} destination */
async function prepareStaging(destination) {
  const target = resolve(destination);
  await fs.mkdir(dirname(target), { recursive: true });
  try {
    const stat = await fs.stat(target);
    if (!stat.isDirectory() || (await fs.readdir(target)).length > 0) {
      throw new Error(`Backup destination must be a new or empty directory: ${target}`);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const staging = join(dirname(target), `.${basename(target)}.${randomUUID()}.backup-tmp`);
  await fs.mkdir(staging);
  return { target, staging };
}

/** @param {string} staging @param {string} target */
async function commitStaging(staging, target) {
  try {
    const stat = await fs.stat(target);
    if (!stat.isDirectory() || (await fs.readdir(target)).length > 0) {
      throw new Error(`Backup destination is no longer empty: ${target}`);
    }
    await fs.rm(target, { recursive: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    await fs.rename(staging, target);
  } catch (error) {
    if (error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST' || error?.code === 'EPERM') {
      const entries = await fs.readdir(target).catch(() => null);
      if (entries !== null && entries.length > 0) {
        throw new Error(`Backup destination is no longer empty: ${target}`, { cause: error });
      }
    }
    throw error;
  }
  await syncDirectory(dirname(target));
}

/** @param {string} source @param {string} destination */
async function copyTree(source, destination) {
  await fs.mkdir(destination, { recursive: true });
  const entries = await fs.readdir(source, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const input = join(source, entry.name);
    const output = join(destination, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Backup cannot follow symbolic link: ${input}`);
    if (entry.isDirectory()) await copyTree(input, output);
    else if (entry.isFile()) await fs.copyFile(input, output);
    else throw new Error(`Backup cannot archive special file: ${input}`);
  }
}

/** @param {string} root @param {string} [prefix] @returns {Promise<string[]>} */
async function listFiles(root, prefix = '') {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' && prefix === '') return [];
    throw error;
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  const files = [];
  for (const entry of entries) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    const absolute = join(root, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Backup cannot follow symbolic link: ${absolute}`);
    if (entry.isDirectory()) files.push(...await listFiles(absolute, path));
    else if (entry.isFile()) files.push(path);
    else throw new Error(`Backup cannot archive special file: ${absolute}`);
  }
  return files;
}

/** @param {unknown} value @returns {value is { encrypt: Function, decrypt: Function }} */
function isEnvelopeCrypto(value) {
  return value !== null && typeof value === 'object'
    && typeof value.encrypt === 'function' && typeof value.decrypt === 'function';
}

/** @param {Record<string, any>} options */
function encryptionOptions(options) {
  const encryption = options.encryption;
  if (isEnvelopeCrypto(options.crypto)) return { crypto: options.crypto, options };
  if (isEnvelopeCrypto(options.envelopeCrypto)) return { crypto: options.envelopeCrypto, options };
  if (isEnvelopeCrypto(encryption)) return { crypto: encryption, options };
  if (encryption !== undefined && encryption !== null && encryption !== false) {
    assertObject(encryption, 'encryption options');
    if (isEnvelopeCrypto(encryption.crypto)) {
      return { crypto: encryption.crypto, options: { ...options, ...encryption } };
    }
  }
  const nested = encryption !== null && typeof encryption === 'object' && !Array.isArray(encryption)
    ? encryption
    : {};
  const key = options.key ?? nested.key;
  if (key === undefined) return { crypto: null, options };
  const keyId = options.keyId ?? nested.keyId ?? 'default';
  return {
    crypto: new EnvelopeCrypto({ key, keyId }),
    options: { ...options, ...nested, keyId },
  };
}

/** @param {Record<string, any> | Uint8Array | string} options @param {Record<string, any>} manifest */
function decryptionCrypto(options, manifest) {
  if (typeof options === 'string' || options instanceof Uint8Array) options = { key: options };
  assertObject(options, 'backup verification options');
  if (manifest.encryption === null) return null;
  const nestedKeyId = options.encryption !== null && typeof options.encryption === 'object'
    && !Array.isArray(options.encryption) ? options.encryption.keyId : undefined;
  const resolved = encryptionOptions(options.keyId === undefined && nestedKeyId === undefined
    ? { ...options, keyId: manifest.encryption.keyId }
    : options);
  if (resolved.crypto === null) {
    throw new BackupIntegrityError('An encryption key or EnvelopeCrypto instance is required');
  }
  return resolved.crypto;
}

/** @param {Record<string, any>} manifest */
function manifestDigest(manifest) {
  const { manifestChecksum, ...body } = manifest;
  return checksums(Buffer.from(JSON.stringify(body), 'utf8'));
}

/** @param {Record<string, any>} manifest */
function sealManifest(manifest) {
  return { ...manifest, manifestChecksum: manifestDigest(manifest) };
}

/** @param {string} directory */
async function readManifest(directory) {
  assertPath(directory, 'backup directory');
  const manifestPath = join(resolve(directory), BACKUP_MANIFEST);
  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch (error) {
    throw new BackupIntegrityError(`Cannot read a complete backup manifest: ${manifestPath}`, { cause: error });
  }
  assertObject(parsed, 'backup manifest');
  if (parsed.manifestChecksum === undefined) {
    throw new BackupIntegrityError('Backup manifest has no checksum');
  }
  const expected = parsed.manifestChecksum;
  assertObject(expected, 'manifest checksum');
  assertHex(expected.sha256, 'manifest SHA-256', 64);
  assertHex(expected.crc32c, 'manifest CRC32C', 8);
  const actual = manifestDigest(parsed);
  if (actual.sha256 !== expected.sha256 || actual.crc32c !== expected.crc32c) {
    throw new BackupIntegrityError('Backup manifest checksum mismatch');
  }
  validateManifest(parsed);
  return parsed;
}

/** @param {Record<string, any>} manifest */
function validateManifest(manifest) {
  if (manifest.format !== BACKUP_FORMAT || manifest.version !== BACKUP_VERSION) {
    throw new BackupIntegrityError('Unsupported backup format or version');
  }
  if (typeof manifest.id !== 'string' || manifest.id.length === 0
    || typeof manifest.baseId !== 'string' || manifest.baseId.length === 0) {
    throw new BackupIntegrityError('Backup IDs must be non-empty strings');
  }
  if (manifest.kind !== 'full' && manifest.kind !== 'incremental') {
    throw new BackupIntegrityError('Backup kind must be full or incremental');
  }
  if (manifest.kind === 'full') {
    if (manifest.parent !== null || manifest.parentId !== null || manifest.id !== manifest.baseId) {
      throw new BackupIntegrityError('Full backup chain metadata is invalid');
    }
  } else if (typeof manifest.parent !== 'string' || manifest.parent.length === 0
    || typeof manifest.parentId !== 'string' || manifest.parentId.length === 0) {
    throw new BackupIntegrityError('Incremental backup must identify its parent');
  }
  if (!Number.isSafeInteger(manifest.createdAtMs) || manifest.createdAtMs < 0
    || typeof manifest.createdAt !== 'string' || !Number.isFinite(Date.parse(manifest.createdAt))) {
    throw new BackupIntegrityError('Backup creation timestamp is invalid');
  }
  assertObject(manifest.sequenceWatermarks, 'sequence watermarks');
  if (!Array.isArray(manifest.files) || !Array.isArray(manifest.deleted)) {
    throw new BackupIntegrityError('Backup files and deleted paths must be arrays');
  }
  if (manifest.encryption !== null) {
    assertObject(manifest.encryption, 'backup encryption metadata');
    if (manifest.encryption.algorithm !== 'AES-256-GCM'
      || typeof manifest.encryption.keyId !== 'string' || manifest.encryption.keyId.length === 0) {
      throw new BackupIntegrityError('Backup encryption metadata is invalid');
    }
  }

  const paths = new Set();
  const archives = new Set();
  for (const entry of manifest.files) {
    assertObject(entry, 'backup file entry');
    safeRelativePath(entry.path, 'backup file path');
    safeRelativePath(entry.archive, 'archive path');
    if (paths.has(entry.path) || archives.has(entry.archive)) {
      throw new BackupIntegrityError('Backup contains duplicate file or archive paths');
    }
    paths.add(entry.path);
    archives.add(entry.archive);
    if (entry.mode !== 'replace' && entry.mode !== 'append') {
      throw new BackupIntegrityError('Backup file mode must be replace or append');
    }
    for (const [field, value] of [
      ['offset', entry.offset], ['size', entry.size], ['bytes', entry.bytes], ['storedSize', entry.storedSize],
    ]) assertSize(value, `backup file ${field}`);
    if ((entry.mode === 'replace' && (entry.offset !== 0 || entry.size !== entry.bytes))
      || (entry.mode === 'append' && entry.size !== entry.offset + entry.bytes)) {
      throw new BackupIntegrityError(`Backup payload sizes are inconsistent for ${entry.path}`);
    }
    for (const [field, length] of [
      ['sha256', 64], ['fileSha256', 64], ['storedSha256', 64],
    ]) assertHex(entry[field], `backup file ${field}`, length);
    for (const field of ['crc32c', 'fileCrc32c', 'storedCrc32c']) {
      assertHex(entry[field], `backup file ${field}`, 8);
    }
  }
  const deleted = new Set();
  for (const path of manifest.deleted) {
    safeRelativePath(path, 'deleted backup path');
    if (deleted.has(path) || paths.has(path)) {
      throw new BackupIntegrityError('Backup contains duplicate or conflicting deleted paths');
    }
    deleted.add(path);
  }
}

/** @param {Record<string, any>} manifest @param {Record<string, any> | Uint8Array | string} [options] */
async function verifyManifestPayloads(directory, manifest, options = {}) {
  const crypto = decryptionCrypto(options, manifest);
  for (const entry of manifest.files) {
    const path = archivedPath(directory, entry.archive);
    let stored;
    try {
      stored = await fs.readFile(path);
    } catch (error) {
      throw new BackupIntegrityError(`Backup payload is missing: ${entry.archive}`, { cause: error });
    }
    if (stored.length !== entry.storedSize) {
      throw new BackupIntegrityError(`Backup payload is truncated or has the wrong size: ${entry.archive}`);
    }
    if (sha256(stored) !== entry.storedSha256 || crcHex(stored) !== entry.storedCrc32c) {
      throw new BackupIntegrityError(`Backup payload checksum mismatch: ${entry.archive}`);
    }
    let plain = stored;
    if (manifest.encryption !== null) {
      try {
        plain = crypto.decrypt(stored, {
          keyId: manifest.encryption.keyId,
          expectedContext: `aegis-db/backup/v1\n${entry.path}`,
        });
      } catch (error) {
        throw new BackupIntegrityError(`Backup payload cannot be decrypted: ${entry.archive}`, { cause: error });
      }
    }
    if (plain.length !== entry.bytes || sha256(plain) !== entry.sha256 || crcHex(plain) !== entry.crc32c) {
      throw new BackupIntegrityError(`Decrypted backup payload checksum mismatch: ${entry.archive}`);
    }
  }
}

/**
 * Verifies the manifest, every archived payload, and authenticated encryption.
 * By default a corrupt or unreadable backup throws BackupIntegrityError.
 *
 * @param {string} directory
 * @param {Record<string, any> | Uint8Array | string} [options]
 * @returns {Promise<{ valid: true, directory: string, manifest: Record<string, any>, filesVerified: number } |
 *   { valid: false, directory: string, error: BackupIntegrityError, issues: string[] }>}
 */
export async function verifyBackup(directory, options = {}) {
  const target = resolve(directory);
  try {
    const manifest = await readManifest(target);
    await verifyManifestPayloads(target, manifest, options);
    return { valid: true, directory: target, manifest, filesVerified: manifest.files.length };
  } catch (error) {
    const integrityError = error instanceof BackupIntegrityError
      ? error
      : new BackupIntegrityError(`Backup verification failed: ${error.message}`, { cause: error });
    if (typeof options === 'object' && options !== null && options.throwOnError === false) {
      return { valid: false, directory: target, error: integrityError, issues: integrityError.issues };
    }
    throw integrityError;
  }
}

/** @param {Record<string, any>[]} chain */
function inventoryFromChain(chain) {
  const inventory = new Map();
  for (const manifest of chain) {
    for (const path of manifest.deleted) inventory.delete(path);
    for (const entry of manifest.files) {
      inventory.set(entry.path, {
        size: entry.size,
        fileSha256: entry.fileSha256,
        fileCrc32c: entry.fileCrc32c,
      });
    }
  }
  return inventory;
}

/** @param {string} directory @param {Record<string, any> | Uint8Array | string} [options] */
async function loadVerifiedChain(directory, options = {}) {
  const chain = [];
  const visited = new Set();
  let current = resolve(directory);
  while (true) {
    if (visited.has(current)) throw new BackupIntegrityError('Backup parent chain contains a cycle');
    visited.add(current);
    const verified = await verifyBackup(current, options);
    if (!verified.valid) throw verified.error;
    chain.unshift(verified.manifest);
    if (verified.manifest.kind === 'full') break;
    current = resolve(dirname(current), verified.manifest.parent);
  }
  for (let index = 0; index < chain.length; index += 1) {
    const manifest = chain[index];
    if ((index === 0 && manifest.kind !== 'full') || (index > 0 && manifest.kind !== 'incremental')) {
      throw new BackupIntegrityError('Backup chain must start with one full backup followed by incrementals');
    }
    if (index > 0) {
      const parent = chain[index - 1];
      if (manifest.parentId !== parent.id || manifest.baseId !== parent.baseId) {
        throw new BackupIntegrityError('Backup chain parent or base ID mismatch');
      }
    }
  }
  return chain;
}

/** @param {any} store @param {any} tsdb @param {Record<string, any>} options */
function validateSources(store, tsdb, options) {
  if (store !== null && store !== undefined) {
    if (typeof store.checkpoint !== 'function' || typeof store._enqueueWrite !== 'function') {
      throw new TypeError('store must be an open LSMStore');
    }
  }
  if (tsdb !== null && tsdb !== undefined) {
    if (typeof tsdb._enqueue !== 'function' || typeof tsdb._flush !== 'function') {
      throw new TypeError('tsdb must be an open TSDB');
    }
  }
  if ((store === null || store === undefined) && (tsdb === null || tsdb === undefined)) {
    throw new TypeError('At least one LSMStore or TSDB source is required');
  }
  assertObject(options, 'backup options');
}

/** @param {TSDB} tsdb @param {() => Promise<any>} operation */
async function withTsdbLock(tsdb, operation) {
  return tsdb === null || tsdb === undefined ? operation() : tsdb._enqueue(operation);
}

/** @param {LSMStore} store @param {() => Promise<any>} operation */
async function withStoreLock(store, operation) {
  return store === null || store === undefined ? operation() : store._enqueueWrite(operation);
}

/** @param {LSMStore | null} store @param {TSDB | null} tsdb */
function watermarks(store, tsdb, checkpoint = null) {
  const tsdbStats = tsdb?.stats() ?? null;
  return {
    lsm: store === null || store === undefined ? null : {
      sequence: checkpoint?.sequence ?? store.lastSequence,
      logNumber: checkpoint?.logNumber ?? store.versions.logNumber,
      nextFileNumber: checkpoint?.nextFileNumber ?? store.versions.nextFileNumber,
    },
    tsdb: tsdbStats === null ? null : {
      blockCount: tsdbStats.blockCount,
      headSamples: tsdbStats.headSamples,
      headMinTime: tsdbStats.headMinTime,
      headMaxTime: tsdbStats.headMaxTime,
      sampleCount: tsdbStats.numSamples,
      tombstones: tsdbStats.tombstones,
    },
  };
}

/** @param {any} storeOrOptions @param {any} tsdb @param {any} destination @param {any} options */
function fullArguments(storeOrOptions, tsdb, destination, options) {
  if (storeOrOptions !== null && typeof storeOrOptions === 'object'
    && !Array.isArray(storeOrOptions) && typeof storeOrOptions.checkpoint !== 'function'
    && ('store' in storeOrOptions || 'lsm' in storeOrOptions || 'tsdb' in storeOrOptions)) {
    const input = { ...storeOrOptions };
    return {
      store: input.store ?? input.lsm ?? null,
      tsdb: input.tsdb ?? null,
      destination: input.destination ?? input.backupDir ?? input.dir,
      options: input,
    };
  }
  return { store: storeOrOptions ?? null, tsdb: tsdb ?? null, destination, options: options ?? {} };
}

/**
 * Creates a full, independent LSM checkpoint and TSDB snapshot. Payload files are
 * encrypted independently when crypto/key is supplied.
 *
 * Supports createFullBackup(store, tsdb, destination, options) and an object
 * containing { store|lsm, tsdb, destination, crypto|encryption|key }.
 */
export async function createFullBackup(storeOrOptions, tsdb, destination, options = {}) {
  const args = fullArguments(storeOrOptions, tsdb, destination, options);
  validateSources(args.store, args.tsdb, args.options);
  assertPath(args.destination, 'backup destination');
  const { target, staging } = await prepareStaging(args.destination);
  const { crypto, options: cryptoOptions } = encryptionOptions(args.options);
  try {
    let checkpoint = null;
    await withTsdbLock(args.tsdb, async () => {
      if (args.tsdb !== null) await args.tsdb._flush();
      if (args.store !== null) checkpoint = await args.store.checkpoint(join(staging, 'lsm'));
      if (args.tsdb !== null) {
        await args.tsdb._wal.sync();
        await copyTree(args.tsdb.directory, join(staging, 'tsdb'));
      }
    });

    const files = [];
    for (const path of await listFiles(staging)) {
      const absolute = archivedPath(staging, path);
      const plain = await fs.readFile(absolute);
      let stored = plain;
      if (crypto !== null) {
        stored = crypto.encrypt(plain, {
          keyId: cryptoOptions.keyId ?? crypto.activeKeyId,
          expectedContext: undefined,
          context: `aegis-db/backup/v1\n${path}`,
        });
        await atomicWrite(absolute, stored);
      }
      const whole = checksums(plain);
      const storedChecksums = stored === plain ? whole : checksums(stored);
      files.push({
        path,
        archive: path,
        mode: 'replace',
        offset: 0,
        size: plain.length,
        bytes: plain.length,
        storedSize: stored.length,
        ...whole,
        fileSha256: whole.sha256,
        fileCrc32c: whole.crc32c,
        storedSha256: storedChecksums.sha256,
        storedCrc32c: storedChecksums.crc32c,
      });
    }
    const id = randomUUID();
    const createdAtMs = Date.now();
    const manifest = sealManifest({
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      id,
      baseId: id,
      kind: 'full',
      parent: null,
      parentId: null,
      createdAt: new Date(createdAtMs).toISOString(),
      createdAtMs,
      encryption: crypto === null ? null : {
        algorithm: 'AES-256-GCM',
        keyId: cryptoOptions.keyId ?? crypto.activeKeyId ?? 'default',
      },
      sequenceWatermarks: watermarks(args.store, args.tsdb, checkpoint),
      files,
      deleted: [],
    });
    await atomicWrite(join(staging, BACKUP_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    await syncDirectory(staging);
    await commitStaging(staging, target);
    return {
      ...manifest,
      directory: target,
      manifestPath: join(target, BACKUP_MANIFEST),
      sequence: manifest.sequenceWatermarks.lsm?.sequence ?? null,
    };
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/** @param {any[]} args */
function incrementalArguments(args) {
  const [first, second, third, fourth, fifth] = args;
  if (first !== null && typeof first === 'object' && !Array.isArray(first)
    && typeof first.checkpoint !== 'function'
    && ('store' in first || 'lsm' in first || 'tsdb' in first)) {
    return {
      store: first.store ?? first.lsm ?? null,
      tsdb: first.tsdb ?? null,
      destination: first.destination ?? first.backupDir ?? first.dir,
      parent: first.parent ?? first.parentDir ?? first.previousBackup ?? first.baseBackup ?? first.base,
      options: first,
    };
  }
  if (typeof fourth === 'string' || typeof fifth === 'string') {
    return {
      store: first ?? null,
      tsdb: second ?? null,
      parent: third,
      destination: fourth,
      options: fifth ?? {},
    };
  }
  const options = fourth ?? {};
  assertObject(options, 'incremental backup options');
  return {
    store: first ?? null,
    tsdb: second ?? null,
    destination: third,
    parent: options.parent ?? options.parentDir ?? options.previousBackup ?? options.baseBackup ?? options.base,
    options,
  };
}

/** @param {LSMStore | null} store @param {TSDB | null} tsdb */
async function liveFiles(store, tsdb) {
  const files = new Map();
  if (store !== null) {
    for (const path of await listFiles(store.dir)) {
      if (path !== 'LOCK') files.set(`lsm/${path}`, join(store.dir, ...path.split('/')));
    }
  }
  if (tsdb !== null) {
    for (const path of await listFiles(tsdb.directory)) {
      files.set(`tsdb/${path}`, join(tsdb.directory, ...path.split('/')));
    }
  }
  return files;
}

/** @param {string} path */
function canAppend(path) {
  return /^lsm\/\d+\.(?:wal|log)$/u.test(path) || path === 'tsdb/head.wal';
}

/**
 * Captures a chained incremental archive. Unchanged files are omitted, growing
 * WALs store only their new suffix, and changed blocks/manifests plus deletions
 * are recorded for exact ordered replay.
 *
 * Positional forms are (store, tsdb, destination, { parent, ...options }) and
 * (store, tsdb, parent, destination, options). Object arguments are also accepted.
 */
export async function createIncrementalBackup(...args) {
  const input = incrementalArguments(args);
  validateSources(input.store, input.tsdb, input.options);
  assertPath(input.destination, 'incremental backup destination');
  assertPath(input.parent, 'parent backup directory');
  const parentDirectory = resolve(input.parent);
  const chain = await loadVerifiedChain(parentDirectory, input.options);
  const previousInventory = inventoryFromChain(chain);
  const parent = chain.at(-1);
  const { target, staging } = await prepareStaging(input.destination);
  const { crypto, options: cryptoOptions } = encryptionOptions(input.options);
  try {
    let checkpointWatermarks;
    await withTsdbLock(input.tsdb, () => withStoreLock(input.store, async () => {
      if (input.store !== null) await input.store.wal.sync();
      if (input.tsdb !== null) await input.tsdb._wal.sync();
      checkpointWatermarks = watermarks(input.store, input.tsdb);
      const current = await liveFiles(input.store, input.tsdb);
      const files = [];
      let archiveIndex = 0;
      for (const [path, absolute] of [...current.entries()].sort(([left], [right]) => left.localeCompare(right))) {
        const plain = await fs.readFile(absolute);
        const whole = checksums(plain);
        const previous = previousInventory.get(path);
        if (previous !== undefined && previous.size === plain.length
          && previous.fileSha256 === whole.sha256 && previous.fileCrc32c === whole.crc32c) continue;

        let mode = 'replace';
        let offset = 0;
        let payload = plain;
        if (previous !== undefined && plain.length > previous.size && canAppend(path)) {
          const prefix = plain.subarray(0, previous.size);
          if (sha256(prefix) === previous.fileSha256 && crcHex(prefix) === previous.fileCrc32c) {
            mode = 'append';
            offset = previous.size;
            payload = plain.subarray(previous.size);
          }
        }
        let stored = payload;
        if (crypto !== null) {
          stored = crypto.encrypt(payload, {
            keyId: cryptoOptions.keyId ?? crypto.activeKeyId,
            context: `aegis-db/backup/v1\n${path}`,
          });
        }
        const archive = `payload/${String(archiveIndex).padStart(8, '0')}.bin`;
        archiveIndex += 1;
        await atomicWrite(archivedPath(staging, archive), stored);
        const payloadChecksums = payload === plain ? whole : checksums(payload);
        const storedChecksums = stored === payload ? payloadChecksums : checksums(stored);
        files.push({
          path,
          archive,
          mode,
          offset,
          size: plain.length,
          bytes: payload.length,
          storedSize: stored.length,
          ...payloadChecksums,
          fileSha256: whole.sha256,
          fileCrc32c: whole.crc32c,
          storedSha256: storedChecksums.sha256,
          storedCrc32c: storedChecksums.crc32c,
        });
      }
      const deleted = [...previousInventory.keys()]
        .filter((path) => !current.has(path))
        .sort((left, right) => left.localeCompare(right));
      input.captured = { files, deleted };
    }));

    const id = randomUUID();
    const createdAtMs = Date.now();
    const manifest = sealManifest({
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      id,
      baseId: parent.baseId,
      kind: 'incremental',
      parent: basename(parentDirectory),
      parentId: parent.id,
      createdAt: new Date(createdAtMs).toISOString(),
      createdAtMs,
      encryption: crypto === null ? null : {
        algorithm: 'AES-256-GCM',
        keyId: cryptoOptions.keyId ?? crypto.activeKeyId ?? 'default',
      },
      sequenceWatermarks: checkpointWatermarks,
      files: input.captured.files,
      deleted: input.captured.deleted,
    });
    await atomicWrite(join(staging, BACKUP_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    await syncDirectory(staging);
    await commitStaging(staging, target);
    return {
      ...manifest,
      directory: target,
      manifestPath: join(target, BACKUP_MANIFEST),
      sequence: manifest.sequenceWatermarks.lsm?.sequence ?? null,
    };
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/** @param {string} path @param {string} stop */
async function removeEmptyParents(path, stop) {
  let current = dirname(path);
  while (current !== stop) {
    try {
      await fs.rmdir(current);
    } catch (error) {
      if (error.code === 'ENOENT') {
        current = dirname(current);
        continue;
      }
      if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') break;
      throw error;
    }
    current = dirname(current);
  }
}

/** @param {string} target @param {BackupFileEntry} entry @param {Buffer} plain */
async function replayFile(target, entry, plain) {
  const output = archivedPath(target, entry.path);
  if (entry.mode === 'replace') {
    await atomicWrite(output, plain);
  } else {
    const handle = await fs.open(output, 'r+');
    try {
      const stat = await handle.stat();
      if (stat.size !== entry.offset) {
        throw new BackupIntegrityError(`Incremental offset mismatch for ${entry.path}`);
      }
      let written = 0;
      while (written < plain.length) {
        const result = await handle.write(plain, written, plain.length - written, entry.offset + written);
        if (result.bytesWritten === 0) throw new Error(`Restore made no progress writing ${entry.path}`);
        written += result.bytesWritten;
      }
      await handle.truncate(entry.size);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  const restored = await fs.readFile(output);
  if (restored.length !== entry.size || sha256(restored) !== entry.fileSha256
    || crcHex(restored) !== entry.fileCrc32c) {
    throw new BackupIntegrityError(`Restored file checksum mismatch: ${entry.path}`);
  }
}

/**
 * Restores a full backup and every dependent incremental, in capture order, to a
 * fresh directory. The returned lsmDir/tsdbDir can be opened normally.
 *
 * @param {string} backupDirectory Full backup or any incremental in its chain.
 * @param {string} destination Fresh restore directory.
 * @param {Record<string, any> | Uint8Array | string} [options]
 */
export async function restoreBackup(backupDirectory, destination, options = {}) {
  if (backupDirectory !== null && typeof backupDirectory === 'object' && !Array.isArray(backupDirectory)
    && !(backupDirectory instanceof Uint8Array)) {
    const input = backupDirectory;
    destination = input.destination ?? input.restoreDir ?? input.dir;
    options = input;
    backupDirectory = input.backupDir ?? input.backup ?? input.source;
  }
  assertPath(backupDirectory, 'backup directory');
  assertPath(destination, 'restore destination');
  const chain = await loadVerifiedChain(backupDirectory, options);
  const { target, staging } = await prepareStaging(destination);
  try {
    let currentDirectory = resolve(backupDirectory);
    const directories = [];
    const visited = new Set();
    while (true) {
      if (visited.has(currentDirectory)) throw new BackupIntegrityError('Backup parent chain contains a cycle');
      visited.add(currentDirectory);
      const manifest = await readManifest(currentDirectory);
      directories.unshift({ directory: currentDirectory, manifest });
      if (manifest.kind === 'full') break;
      currentDirectory = resolve(dirname(currentDirectory), manifest.parent);
    }
    for (const { directory, manifest } of directories) {
      for (const path of manifest.deleted) {
        const output = archivedPath(staging, path);
        await fs.rm(output, { force: true });
        await removeEmptyParents(output, staging);
      }
      const crypto = decryptionCrypto(options, manifest);
      for (const entry of manifest.files) {
        let plain = await fs.readFile(archivedPath(directory, entry.archive));
        if (manifest.encryption !== null) {
          plain = crypto.decrypt(plain, {
            keyId: manifest.encryption.keyId,
            expectedContext: `aegis-db/backup/v1\n${entry.path}`,
          });
        }
        await replayFile(staging, entry, plain);
      }
    }
    await syncDirectory(staging);
    await commitStaging(staging, target);
    const manifest = chain.at(-1);
    return {
      directory: target,
      lsmDir: join(target, 'lsm'),
      tsdbDir: join(target, 'tsdb'),
      sequence: manifest.sequenceWatermarks.lsm?.sequence ?? null,
      sequenceWatermarks: manifest.sequenceWatermarks,
      manifest,
      chain: chain.map((entry) => entry.id),
    };
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Keeps the newest retainFull full backups and every incremental belonging to
 * those bases. Older complete chains are removed together.
 *
 * @param {string} directory Parent directory containing backup directories.
 * @param {number} retainFull Number of full backup chains to retain.
 * @returns {Promise<string[]>} Removed backup directories.
 */
export async function pruneBackups(directory, retainFull) {
  assertPath(directory, 'backup root directory');
  if (!Number.isSafeInteger(retainFull) || retainFull < 0) {
    throw new RangeError('retainFull must be a non-negative safe integer');
  }
  const root = resolve(directory);
  const backups = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name);
    try {
      const manifest = await readManifest(path);
      backups.push({ directory: path, manifest });
    } catch (error) {
      if (error.cause?.code === 'ENOENT') continue;
      throw error;
    }
  }
  const full = backups.filter((backup) => backup.manifest.kind === 'full')
    .sort((left, right) => right.manifest.createdAtMs - left.manifest.createdAtMs
      || right.manifest.id.localeCompare(left.manifest.id));
  const retainedBases = new Set(full.slice(0, retainFull).map((backup) => backup.manifest.id));
  const kept = backups.filter((backup) => retainedBases.has(backup.manifest.baseId));
  const removed = backups.filter((backup) => !retainedBases.has(backup.manifest.baseId))
    .sort((left, right) => left.manifest.createdAtMs - right.manifest.createdAtMs);
  for (const backup of removed) await fs.rm(backup.directory, { recursive: true, force: true });
  const result = removed.map((backup) => backup.directory);
  Object.defineProperties(result, {
    removed: { value: result },
    kept: { value: kept.map((backup) => backup.directory) },
  });
  return result;
}

/** Convenience stateful facade for scheduled full and incremental archives. */
export class BackupManager {
  /** @param {{ store?: LSMStore, lsm?: LSMStore, tsdb?: TSDB, directory: string,
   *   crypto?: EnvelopeCrypto, encryption?: object, key?: Uint8Array | string, keyId?: string }} options */
  constructor(options) {
    assertObject(options, 'BackupManager options');
    assertPath(options.directory, 'backup root directory');
    this.store = options.store ?? options.lsm ?? null;
    this.tsdb = options.tsdb ?? null;
    validateSources(this.store, this.tsdb, options);
    this.directory = resolve(options.directory);
    this.options = { ...options };
    delete this.options.store;
    delete this.options.lsm;
    delete this.options.tsdb;
    delete this.options.directory;
    this.lastBackup = null;
  }

  /** @param {string} [destination] @param {Record<string, any>} [options] */
  async full(destination = join(this.directory, `full-${Date.now()}-${randomUUID()}`), options = {}) {
    const result = await createFullBackup({
      ...this.options, ...options, store: this.store, tsdb: this.tsdb, destination,
    });
    this.lastBackup = result.directory;
    return result;
  }

  /** @param {string} [destination] @param {Record<string, any>} [options] */
  async incremental(destination = join(this.directory, `incremental-${Date.now()}-${randomUUID()}`), options = {}) {
    const parent = options.parent ?? this.lastBackup;
    if (parent === null) throw new Error('Create a full backup or provide a parent before archiving incrementally');
    const result = await createIncrementalBackup({
      ...this.options, ...options, store: this.store, tsdb: this.tsdb, parent, destination,
    });
    this.lastBackup = result.directory;
    return result;
  }

  /** @param {string} directory @param {Record<string, any>} [options] */
  verify(directory = this.lastBackup, options = {}) {
    if (directory === null) throw new Error('No backup is selected');
    return verifyBackup(directory, { ...this.options, ...options });
  }

  /** @param {string} destination @param {Record<string, any>} [options] */
  restore(destination, options = {}) {
    if (this.lastBackup === null && options.backupDir === undefined) throw new Error('No backup is selected');
    return restoreBackup(options.backupDir ?? this.lastBackup, destination, { ...this.options, ...options });
  }

  /** @param {number} retainFull */
  prune(retainFull) {
    return pruneBackups(this.directory, retainFull);
  }
}

export const backupFull = createFullBackup;
export const backupIncremental = createIncrementalBackup;
export const archiveIncremental = createIncrementalBackup;
export const restore = restoreBackup;
export const pruneRetention = pruneBackups;

export default BackupManager;
