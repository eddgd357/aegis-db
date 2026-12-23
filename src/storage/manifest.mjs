import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';

import { WALReader, WALWriter } from './wal.mjs';

const CURRENT_FILE = 'CURRENT';
const MANIFEST_PATTERN = /^MANIFEST-(\d{6,})$/;

/** @param {unknown} value @param {string} name */
function assertOptions(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is number} */
function assertNonNegativeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is number} */
function assertLevel(value, name = 'level') {
  assertNonNegativeInteger(value, name);
}

/** @param {unknown} value @param {string} name @returns {Buffer} */
function toBytes(value, name) {
  if (typeof value === 'string') {
    return Buffer.from(value);
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }
  throw new TypeError(`${name} must be a string, Buffer, or Uint8Array`);
}

/** @param {unknown} value @returns {string | null} */
function encodeOptionalKey(value) {
  return value === null ? null : value.toString('base64');
}

/** @param {unknown} value @param {string} name @returns {Buffer | null} */
function decodeOptionalKey(value, name) {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new TypeError(`${name} must be a base64 string or null`);
  }
  return Buffer.from(value, 'base64');
}

/** @param {unknown} value @param {string} name */
function validateFile(value, name) {
  assertOptions(value, name);
  assertLevel(value.level);
  for (const field of ['fileNumber', 'fileSize', 'minSeq', 'maxSeq', 'entryCount', 'tombstoneCount']) {
    assertNonNegativeInteger(value[field], `${name}.${field}`);
  }
  toBytes(value.minKey, `${name}.minKey`);
  toBytes(value.maxKey, `${name}.maxKey`);
}

/** @param {unknown} value @param {string} name */
function validateDeletedFile(value, name) {
  assertOptions(value, name);
  assertLevel(value.level);
  assertNonNegativeInteger(value.fileNumber, `${name}.fileNumber`);
}

/** @param {unknown} value @param {string} name */
function validateCompactPointer(value, name) {
  assertOptions(value, name);
  assertLevel(value.level);
  toBytes(value.key, `${name}.key`);
}

/** @param {number} fileNumber @returns {string} */
export function manifestFileName(fileNumber) {
  assertNonNegativeInteger(fileNumber, 'manifest fileNumber');
  return `MANIFEST-${String(fileNumber).padStart(6, '0')}`;
}

/** @param {string} directory */
async function syncDirectory(directory) {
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

/**
 * Atomically replaces CURRENT with a validated manifest basename.
 *
 * @param {string} directory
 * @param {string} fileName
 */
export async function writeCurrentAtomic(directory, fileName) {
  if (typeof directory !== 'string' || directory.length === 0) {
    throw new TypeError('Manifest directory must be a non-empty string');
  }
  if (typeof fileName !== 'string' || !MANIFEST_PATTERN.test(fileName)
    || basename(fileName) !== fileName) {
    throw new TypeError('CURRENT must point to a MANIFEST-XXXXXX basename');
  }
  await fs.mkdir(directory, { recursive: true });
  const currentPath = join(directory, CURRENT_FILE);
  const temporaryPath = join(
    directory,
    `.CURRENT.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle;
  try {
    handle = await fs.open(temporaryPath, 'wx');
    await handle.writeFile(`${fileName}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temporaryPath, currentPath);
    await syncDirectory(directory);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export class VersionEdit {
  /**
   * @param {{ addFiles?: Array<object>, deleteFiles?: Array<object>,
   *   lastSequence?: number, nextFileNumber?: number, logNumber?: number,
   *   prevLogNumber?: number, compactPointers?: Array<object> | Record<string, unknown> }} [fields]
   */
  constructor(fields = {}) {
    assertOptions(fields, 'VersionEdit fields');
    const addFiles = fields.addFiles ?? [];
    const deleteFiles = fields.deleteFiles ?? [];
    if (!Array.isArray(addFiles) || !Array.isArray(deleteFiles)) {
      throw new TypeError('addFiles and deleteFiles must be arrays');
    }
    this.addFiles = addFiles.map((file, index) => {
      validateFile(file, `addFiles[${index}]`);
      return {
        level: file.level,
        fileNumber: file.fileNumber,
        fileSize: file.fileSize,
        minKey: toBytes(file.minKey, `addFiles[${index}].minKey`),
        maxKey: toBytes(file.maxKey, `addFiles[${index}].maxKey`),
        minSeq: file.minSeq,
        maxSeq: file.maxSeq,
        entryCount: file.entryCount,
        tombstoneCount: file.tombstoneCount,
      };
    });
    this.deleteFiles = deleteFiles.map((file, index) => {
      validateDeletedFile(file, `deleteFiles[${index}]`);
      return { level: file.level, fileNumber: file.fileNumber };
    });

    let compactPointers = fields.compactPointers ?? [];
    if (!Array.isArray(compactPointers)) {
      assertOptions(compactPointers, 'compactPointers');
      compactPointers = Object.entries(compactPointers).map(([level, key]) => ({
        level: Number(level),
        key,
      }));
    }
    this.compactPointers = compactPointers.map((pointer, index) => {
      validateCompactPointer(pointer, `compactPointers[${index}]`);
      return {
        level: pointer.level,
        key: toBytes(pointer.key, `compactPointers[${index}].key`),
      };
    });

    for (const field of ['lastSequence', 'nextFileNumber', 'logNumber', 'prevLogNumber']) {
      const value = fields[field];
      if (value !== undefined) {
        assertNonNegativeInteger(value, field);
      }
      this[field] = value;
    }
  }

  /** @param {object} file @returns {VersionEdit} */
  addFile(file) {
    validateFile(file, 'file');
    this.addFiles.push(new VersionEdit({ addFiles: [file] }).addFiles[0]);
    return this;
  }

  /** @param {number} level @param {number} fileNumber @returns {VersionEdit} */
  deleteFile(level, fileNumber) {
    const edit = new VersionEdit({ deleteFiles: [{ level, fileNumber }] });
    this.deleteFiles.push(edit.deleteFiles[0]);
    return this;
  }

  /** @param {number} level @param {Uint8Array | string} key @returns {VersionEdit} */
  setCompactPointer(level, key) {
    const edit = new VersionEdit({ compactPointers: [{ level, key }] });
    this.compactPointers.push(edit.compactPointers[0]);
    return this;
  }

  toJSON() {
    return {
      ...(this.addFiles.length > 0 ? {
        addFiles: this.addFiles.map((file) => ({
          ...file,
          minKey: encodeOptionalKey(file.minKey),
          maxKey: encodeOptionalKey(file.maxKey),
        })),
      } : {}),
      ...(this.deleteFiles.length > 0 ? { deleteFiles: this.deleteFiles } : {}),
      ...(this.lastSequence !== undefined ? { lastSequence: this.lastSequence } : {}),
      ...(this.nextFileNumber !== undefined ? { nextFileNumber: this.nextFileNumber } : {}),
      ...(this.logNumber !== undefined ? { logNumber: this.logNumber } : {}),
      ...(this.prevLogNumber !== undefined ? { prevLogNumber: this.prevLogNumber } : {}),
      ...(this.compactPointers.length > 0 ? {
        compactPointers: this.compactPointers.map((pointer) => ({
          level: pointer.level,
          key: pointer.key.toString('base64'),
        })),
      } : {}),
    };
  }

  /** @returns {Buffer} */
  serialize() {
    return Buffer.from(JSON.stringify(this.toJSON()), 'utf8');
  }

  encode() { return this.serialize(); }

  /** @param {Uint8Array | string} data @returns {VersionEdit} */
  static deserialize(data) {
    if (typeof data !== 'string' && !(data instanceof Uint8Array)) {
      throw new TypeError('Serialized VersionEdit must be a string or byte array');
    }
    let decoded;
    try {
      decoded = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    } catch (error) {
      throw new RangeError('Invalid VersionEdit JSON', { cause: error });
    }
    assertOptions(decoded, 'Serialized VersionEdit');
    const files = decoded.addFiles ?? [];
    if (Array.isArray(files)) {
      for (const file of files) {
        if (file !== null && typeof file === 'object' && !Array.isArray(file)) {
          file.minKey = decodeOptionalKey(file.minKey, 'addFiles.minKey');
          file.maxKey = decodeOptionalKey(file.maxKey, 'addFiles.maxKey');
        }
      }
    }
    const pointers = decoded.compactPointers ?? [];
    if (Array.isArray(pointers)) {
      for (const pointer of pointers) {
        if (pointer !== null && typeof pointer === 'object' && !Array.isArray(pointer)) {
          pointer.key = decodeOptionalKey(pointer.key, 'compactPointers.key');
        }
      }
    }
    return new VersionEdit(decoded);
  }

  static decode(data) { return VersionEdit.deserialize(data); }
}

export class ManifestLog {
  /**
   * @param {string} directory
   * @param {{ syncOnWrite?: boolean }} [options]
   */
  constructor(directory, options = {}) {
    if (typeof directory !== 'string' || directory.length === 0) {
      throw new TypeError('Manifest directory must be a non-empty string');
    }
    assertOptions(options, 'ManifestLog options');
    const { syncOnWrite = true } = options;
    if (typeof syncOnWrite !== 'boolean') {
      throw new TypeError('syncOnWrite must be a boolean');
    }
    this.directory = directory;
    this.currentPath = join(directory, CURRENT_FILE);
    this.manifestPath = null;
    this.manifestNumber = 0;
    this._syncOnWrite = syncOnWrite;
    this._writer = null;
    this._queue = Promise.resolve();
  }

  get path() { return this.manifestPath; }

  /** @template T @param {() => Promise<T>} operation @returns {Promise<T>} */
  _enqueue(operation) {
    const result = this._queue.then(operation, operation);
    this._queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async _readCurrent() {
    let contents;
    try {
      contents = await fs.readFile(this.currentPath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    }
    const fileName = contents.trim();
    if (!MANIFEST_PATTERN.test(fileName) || basename(fileName) !== fileName) {
      throw new Error('CURRENT does not contain a valid manifest basename');
    }
    return fileName;
  }

  /** @param {number} number */
  async _createEmptyManifest(number) {
    const path = join(this.directory, manifestFileName(number));
    const writer = new WALWriter(path);
    await writer.open();
    await writer.close();
    await writeCurrentAtomic(this.directory, basename(path));
    this.manifestPath = path;
    this.manifestNumber = number;
  }

  async _ensureInitialized() {
    await fs.mkdir(this.directory, { recursive: true });
    const current = await this._readCurrent();
    if (current !== null) {
      this.manifestPath = join(this.directory, current);
      this.manifestNumber = Number(MANIFEST_PATTERN.exec(current)[1]);
      return;
    }
    await this._createEmptyManifest(1);
  }

  async open() {
    await this._enqueue(() => this._ensureInitialized());
    return this;
  }

  /**
   * Reads valid edits. With truncate enabled, a damaged physical tail is removed
   * so subsequent appends cannot inherit an unrecoverable fragment.
   *
   * @param {{ truncate?: boolean, strict?: boolean }} [options]
   */
  async read(options = {}) {
    assertOptions(options, 'ManifestLog read options');
    const { truncate = false, strict = false } = options;
    if (typeof truncate !== 'boolean' || typeof strict !== 'boolean') {
      throw new TypeError('truncate and strict must be booleans');
    }
    return this._enqueue(async () => {
      await this._ensureInitialized();
      await this._closeWriter();
      const reader = new WALReader(this.manifestPath);
      const records = await reader.readAll({ strict });
      let diagnostics = records.diagnostics;
      if (truncate && diagnostics.reason !== null) {
        diagnostics = await reader.truncateToValid();
      }
      const edits = records.map((record) => VersionEdit.deserialize(record));
      Object.defineProperties(edits, {
        diagnostics: { value: diagnostics },
        records: { value: records },
      });
      return edits;
    });
  }

  async recover() {
    return this.read({ truncate: true, strict: false });
  }

  /** @param {VersionEdit | object} value */
  async append(value) {
    const edit = value instanceof VersionEdit ? value : new VersionEdit(value);
    const payload = edit.serialize();
    return this._enqueue(async () => {
      await this._ensureInitialized();
      if (this._writer === null) {
        this._writer = new WALWriter(this.manifestPath, { syncOnWrite: this._syncOnWrite });
        await this._writer.open();
      }
      try {
        await this._writer.append(payload);
      } catch (error) {
        await this._writer.close().catch(() => undefined);
        this._writer = null;
        await new WALReader(this.manifestPath).truncateToValid().catch(() => undefined);
        throw error;
      }
      return edit;
    });
  }

  /**
   * Writes a complete snapshot into a new manifest, then atomically switches
   * CURRENT. Older manifests are removed only after the pointer swap succeeds.
   *
   * @param {VersionEdit | object} value
   * @returns {Promise<string>} New manifest path.
   */
  writeSnapshot(value) {
    const edit = value instanceof VersionEdit ? value : new VersionEdit(value);
    return this._enqueue(async () => {
      await this._ensureInitialized();
      await this._closeWriter();
      const oldPath = this.manifestPath;
      let number = this.manifestNumber + 1;
      let path = join(this.directory, manifestFileName(number));
      while (await fs.stat(path).then(() => true, (error) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      })) {
        number += 1;
        path = join(this.directory, manifestFileName(number));
      }

      let switched = false;
      try {
        const writer = new WALWriter(path, { syncOnWrite: this._syncOnWrite });
        await writer.open();
        try {
          await writer.append(edit.serialize());
        } finally {
          await writer.close();
        }
        await writeCurrentAtomic(this.directory, basename(path));
        switched = true;
        this.manifestPath = path;
        this.manifestNumber = number;
      } catch (error) {
        if (!switched) await fs.rm(path, { force: true }).catch(() => undefined);
        throw error;
      }

      const names = await fs.readdir(this.directory);
      await Promise.all(names.map(async (name) => {
        if (MANIFEST_PATTERN.test(name) && join(this.directory, name) !== path) {
          await fs.rm(join(this.directory, name), { force: true });
        }
      }));
      if (oldPath === path) {
        throw new Error('Manifest snapshot did not advance the manifest number');
      }
      return path;
    });
  }

  compact(value) { return this.writeSnapshot(value); }

  async _closeWriter() {
    if (this._writer !== null) {
      const writer = this._writer;
      this._writer = null;
      await writer.close();
    }
  }

  async close() {
    return this._enqueue(() => this._closeWriter());
  }
}

export default VersionEdit;
