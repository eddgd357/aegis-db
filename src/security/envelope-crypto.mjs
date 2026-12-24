// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import {
  createDecipheriv,
  createCipheriv,
  hkdfSync,
  randomBytes,
  scrypt,
} from 'node:crypto';

export const ENVELOPE_MAGIC = 'AEGC';
export const ENVELOPE_VERSION = 1;
export const AES_256_GCM = 1;
export const KEY_BYTES = 32;
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;
export const DEFAULT_CONTEXT = '';
export const DEFAULT_HKDF_INFO = 'aegis-db/envelope/v1';
export const DEK_WRAP_CONTEXT = 'aegis-db/dek-wrap/v1';

const FIXED_HEADER_BYTES = 20;
const MAGIC_BUFFER = Buffer.from(ENVELOPE_MAGIC, 'ascii');
const MAX_SCRYPT_COST = 1_048_576;

export class EnvelopeError extends Error {
  /** @param {string} message @param {string} [code] */
  constructor(message, code = 'ENVELOPE_ERROR') {
    super(message);
    this.name = 'EnvelopeError';
    this.code = code;
  }
}

export class EnvelopeFormatError extends EnvelopeError {
  /** @param {string} message */
  constructor(message) {
    super(message, 'INVALID_ENVELOPE');
    this.name = 'EnvelopeFormatError';
  }
}

export class EnvelopeAuthenticationError extends EnvelopeError {
  /** @param {string} [message] */
  constructor(message = 'Envelope authentication failed') {
    super(message, 'AUTHENTICATION_FAILED');
    this.name = 'EnvelopeAuthenticationError';
  }
}

export class KeyNotFoundError extends EnvelopeError {
  /** @param {string} keyId */
  constructor(keyId) {
    super(`Encryption key not found: ${keyId}`, 'KEY_NOT_FOUND');
    this.name = 'KeyNotFoundError';
    this.keyId = keyId;
  }
}

export class KeyRetiredError extends EnvelopeError {
  /** @param {string} keyId */
  constructor(keyId) {
    super(`Encryption key is retired: ${keyId}`, 'KEY_RETIRED');
    this.name = 'KeyRetiredError';
    this.keyId = keyId;
  }
}

/** @param {unknown} value @param {string} name */
function assertObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/**
 * @param {unknown} value
 * @param {string} name
 * @param {{ allowString?: boolean, copy?: boolean }} [options]
 * @returns {Buffer}
 */
function toBuffer(value, name, options = {}) {
  const { allowString = true, copy = true } = options;
  if (allowString && typeof value === 'string') return Buffer.from(value, 'utf8');
  if (!(value instanceof Uint8Array)) {
    throw new TypeError(`${name} must be ${allowString ? 'a string, ' : ''}Buffer, or Uint8Array`);
  }
  return copy
    ? Buffer.from(value)
    : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

/** @param {unknown} value @param {string} name @returns {Buffer} */
function encryptionKey(value, name = 'key') {
  let key;
  if (typeof value === 'string') {
    if (/^[0-9a-fA-F]{64}$/.test(value)) {
      key = Buffer.from(value, 'hex');
    } else {
      key = Buffer.from(value, 'base64');
      if (key.toString('base64') !== value) {
        throw new TypeError(`${name} must be 32 bytes, hexadecimal, or canonical base64`);
      }
    }
  } else {
    key = toBuffer(value, name, { allowString: false, copy: false });
  }
  if (key.byteLength !== KEY_BYTES) {
    throw new RangeError(`${name} must contain exactly ${KEY_BYTES} bytes for AES-256-GCM`);
  }
  return Buffer.from(key);
}

/** @param {unknown} value @param {string} name @param {boolean} [allowEmpty] @returns {string} */
function headerText(value, name, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) {
    throw new TypeError(`${name} must be ${allowEmpty ? '' : 'a non-empty '}string`);
  }
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.byteLength > 0xffff || bytes.toString('utf8') !== value) {
    throw new RangeError(`${name} must be valid UTF-8 no longer than 65535 bytes`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @param {number} minimum @param {number} maximum */
function integerOption(value, name, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
}

/** @param {number} [length] @returns {Buffer} */
export function generateKey(length = KEY_BYTES) {
  integerOption(length, 'key length', KEY_BYTES, KEY_BYTES);
  return randomBytes(length);
}

/** @param {number} [length] @returns {Buffer} */
export function generateSalt(length = 16) {
  integerOption(length, 'salt length', 16, 1024);
  return randomBytes(length);
}

/**
 * Derives a key with RFC 5869 HKDF-SHA256.
 *
 * @param {Uint8Array | string} inputKeyMaterial
 * @param {{ salt?: Uint8Array | string, info?: Uint8Array | string,
 *   keyLength?: number, digest?: string } | Uint8Array | string} [options]
 * @returns {Buffer}
 */
export function deriveKeyHKDF(inputKeyMaterial, options = {}) {
  if (typeof options === 'string' || options instanceof Uint8Array) options = { salt: options };
  assertObject(options, 'HKDF options');
  const ikm = toBuffer(inputKeyMaterial, 'inputKeyMaterial');
  const salt = toBuffer(options.salt ?? '', 'HKDF salt');
  const info = toBuffer(options.info ?? DEFAULT_HKDF_INFO, 'HKDF info');
  const keyLength = options.keyLength ?? KEY_BYTES;
  const digest = options.digest ?? 'sha256';
  if (digest !== 'sha256') throw new RangeError('HKDF digest must be sha256');
  integerOption(keyLength, 'HKDF keyLength', 1, 255 * 32);
  return Buffer.from(hkdfSync(digest, ikm, salt, info, keyLength));
}

/**
 * Derives a key asynchronously with scrypt. A caller-supplied, stored salt is
 * required so the same parameters can reproduce the key during recovery.
 *
 * @param {Uint8Array | string} password
 * @param {{ salt: Uint8Array | string, keyLength?: number, N?: number,
 *   cost?: number, r?: number, blockSize?: number, p?: number,
 *   parallelization?: number, maxmem?: number } | Uint8Array | string} options
 * @returns {Promise<Buffer>}
 */
export async function deriveKeyScrypt(password, options) {
  if (typeof options === 'string' || options instanceof Uint8Array) options = { salt: options };
  assertObject(options, 'scrypt options');
  if (options.salt === undefined) throw new TypeError('scrypt salt is required');
  const secret = toBuffer(password, 'password');
  const salt = toBuffer(options.salt, 'scrypt salt');
  if (salt.byteLength < 16) throw new RangeError('scrypt salt must contain at least 16 bytes');
  const keyLength = options.keyLength ?? KEY_BYTES;
  const N = options.N ?? options.cost ?? 16_384;
  const r = options.r ?? options.blockSize ?? 8;
  const p = options.p ?? options.parallelization ?? 1;
  integerOption(keyLength, 'scrypt keyLength', 16, 64);
  integerOption(N, 'scrypt N', 2, MAX_SCRYPT_COST);
  if ((N & (N - 1)) !== 0) throw new RangeError('scrypt N must be a power of two');
  integerOption(r, 'scrypt r', 1, 32);
  integerOption(p, 'scrypt p', 1, 16);
  const minimumMemory = 128 * N * r + 128 * r * p + 1024 * 1024;
  const maxmem = options.maxmem ?? Math.max(64 * 1024 * 1024, minimumMemory);
  integerOption(maxmem, 'scrypt maxmem', minimumMemory, 2 * 1024 * 1024 * 1024);
  return new Promise((resolve, reject) => {
    scrypt(secret, salt, keyLength, { N, r, p, maxmem }, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(Buffer.from(derivedKey));
    });
  });
}

export const deriveKeyFromPassword = deriveKeyScrypt;
export const deriveKey = deriveKeyScrypt;
export const hkdf = deriveKeyHKDF;

/**
 * Parses and validates an envelope without decrypting it. The returned offsets
 * allow storage callers to inspect metadata without exposing key material.
 *
 * @param {Uint8Array} envelope
 * @returns {Readonly<{ format: string, version: number, algorithm: string,
 *   keyId: string, context: string, nonceLength: number, tagLength: number,
 *   ciphertextLength: number, plaintextLength: number, headerLength: number,
 *   nonceOffset: number, ciphertextOffset: number, tagOffset: number,
 *   envelopeLength: number }>}
 */
export function parseEnvelopeMetadata(envelope) {
  if (!(envelope instanceof Uint8Array)) {
    throw new TypeError('Envelope must be a Buffer or Uint8Array');
  }
  const bytes = Buffer.from(envelope.buffer, envelope.byteOffset, envelope.byteLength);
  if (bytes.byteLength < FIXED_HEADER_BYTES + 1 + NONCE_BYTES + TAG_BYTES) {
    throw new EnvelopeFormatError('Envelope is truncated');
  }
  if (!bytes.subarray(0, 4).equals(MAGIC_BUFFER)) {
    throw new EnvelopeFormatError('Envelope magic does not match AEGC');
  }
  if (bytes[4] !== ENVELOPE_VERSION) {
    throw new EnvelopeFormatError(`Unsupported envelope version: ${bytes[4]}`);
  }
  if (bytes[5] !== AES_256_GCM) {
    throw new EnvelopeFormatError(`Unsupported envelope algorithm: ${bytes[5]}`);
  }
  if (bytes[6] !== NONCE_BYTES || bytes[7] !== TAG_BYTES) {
    throw new EnvelopeFormatError('Envelope nonce or tag length is invalid');
  }
  const keyIdLength = bytes.readUInt16BE(8);
  const contextLength = bytes.readUInt16BE(10);
  const ciphertextLength = bytes.readUInt32BE(12);
  if (keyIdLength === 0 || bytes.readUInt32BE(16) !== 0) {
    throw new EnvelopeFormatError('Envelope header flags or key ID length are invalid');
  }
  const keyIdOffset = FIXED_HEADER_BYTES;
  const contextOffset = keyIdOffset + keyIdLength;
  const nonceOffset = contextOffset + contextLength;
  const ciphertextOffset = nonceOffset + NONCE_BYTES;
  const tagOffset = ciphertextOffset + ciphertextLength;
  const envelopeLength = tagOffset + TAG_BYTES;
  if (envelopeLength !== bytes.byteLength) {
    throw new EnvelopeFormatError('Envelope length does not match its metadata');
  }
  const keyId = bytes.subarray(keyIdOffset, contextOffset).toString('utf8');
  const context = bytes.subarray(contextOffset, nonceOffset).toString('utf8');
  if (Buffer.from(keyId).byteLength !== keyIdLength
    || Buffer.from(context).byteLength !== contextLength) {
    throw new EnvelopeFormatError('Envelope key ID or context is not valid UTF-8');
  }
  return Object.freeze({
    format: ENVELOPE_MAGIC,
    version: ENVELOPE_VERSION,
    algorithm: 'AES-256-GCM',
    keyId,
    context,
    nonceLength: NONCE_BYTES,
    tagLength: TAG_BYTES,
    ciphertextLength,
    plaintextLength: ciphertextLength,
    headerLength: ciphertextOffset,
    nonceOffset,
    ciphertextOffset,
    tagOffset,
    envelopeLength,
  });
}

/**
 * @param {Uint8Array | string} plaintext
 * @param {Buffer} key
 * @param {string} keyId
 * @param {object} options
 * @returns {Buffer}
 */
function encryptWithKey(plaintext, key, keyId, options) {
  const plain = toBuffer(plaintext, 'plaintext');
  if (plain.byteLength > 0xffffffff) throw new RangeError('Plaintext exceeds the envelope format limit');
  const context = headerText(options.context ?? options.purpose ?? DEFAULT_CONTEXT, 'context', true);
  const keyIdBytes = Buffer.from(keyId, 'utf8');
  const contextBytes = Buffer.from(context, 'utf8');
  const nonceSource = options.randomBytes ?? randomBytes;
  if (typeof nonceSource !== 'function') throw new TypeError('randomBytes must be a function');
  const nonce = toBuffer(nonceSource(NONCE_BYTES), 'generated nonce', {
    allowString: false,
    copy: false,
  });
  if (nonce.byteLength !== NONCE_BYTES) {
    throw new RangeError(`AES-GCM nonce must contain exactly ${NONCE_BYTES} bytes`);
  }
  const header = Buffer.alloc(FIXED_HEADER_BYTES + keyIdBytes.byteLength + contextBytes.byteLength);
  MAGIC_BUFFER.copy(header, 0);
  header[4] = ENVELOPE_VERSION;
  header[5] = AES_256_GCM;
  header[6] = NONCE_BYTES;
  header[7] = TAG_BYTES;
  header.writeUInt16BE(keyIdBytes.byteLength, 8);
  header.writeUInt16BE(contextBytes.byteLength, 10);
  header.writeUInt32BE(plain.byteLength, 12);
  header.writeUInt32BE(0, 16);
  keyIdBytes.copy(header, FIXED_HEADER_BYTES);
  contextBytes.copy(header, FIXED_HEADER_BYTES + keyIdBytes.byteLength);
  const aad = Buffer.concat([header, nonce]);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad, { plaintextLength: plain.byteLength });
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([aad, ciphertext, tag]);
}

/**
 * Encrypts a payload into a self-describing authenticated binary envelope.
 * Metadata, key ID, context, and nonce are AES-GCM additional authenticated data.
 *
 * @param {Uint8Array | string} plaintext
 * @param {Uint8Array | string | KeyRing} keyOrRing
 * @param {{ keyId?: string, activeKeyId?: string, context?: string,
 *   purpose?: string, randomBytes?: (length: number) => Uint8Array }} [options]
 * @returns {Buffer}
 */
export function encryptEnvelope(plaintext, keyOrRing, options = {}) {
  assertObject(options, 'encryption options');
  if (keyOrRing instanceof KeyRing) return keyOrRing.encrypt(plaintext, options);
  const key = encryptionKey(keyOrRing);
  const keyId = headerText(options.keyId ?? options.activeKeyId ?? 'default', 'keyId');
  return encryptWithKey(plaintext, key, keyId, options);
}

/**
 * Authenticates and decrypts an envelope. No plaintext is returned unless the
 * complete header, ciphertext, and tag pass authentication.
 *
 * @param {Uint8Array} envelope
 * @param {Uint8Array | string | KeyRing} keyOrRing
 * @param {{ keyId?: string, context?: string, expectedContext?: string,
 *   purpose?: string }} [options]
 * @returns {Buffer}
 */
export function decryptEnvelope(envelope, keyOrRing, options = {}) {
  assertObject(options, 'decryption options');
  if (keyOrRing instanceof KeyRing) return keyOrRing.decrypt(envelope, options);
  const metadata = parseEnvelopeMetadata(envelope);
  if (options.keyId !== undefined && metadata.keyId !== options.keyId) {
    throw new EnvelopeAuthenticationError('Envelope key ID does not match the expected key');
  }
  const expectedContext = options.expectedContext ?? options.context ?? options.purpose;
  if (expectedContext !== undefined && metadata.context !== expectedContext) {
    throw new EnvelopeAuthenticationError('Envelope storage context does not match');
  }
  return decryptWithMetadata(envelope, encryptionKey(keyOrRing), metadata);
}

/**
 * Wraps a 32-byte data-encryption key (DEK) in an authenticated envelope.
 * Payloads encrypted with the DEK do not need to change when it is re-wrapped.
 *
 * @param {Uint8Array | string} dataKey
 * @param {Uint8Array | string | KeyRing} keyOrRing
 * @param {{ keyId?: string, activeKeyId?: string, context?: string,
 *   purpose?: string, randomBytes?: (length: number) => Uint8Array }} [options]
 * @returns {Buffer}
 */
export function wrapKey(dataKey, keyOrRing, options = {}) {
  assertObject(options, 'key wrapping options');
  const dek = encryptionKey(dataKey, 'dataKey');
  try {
    return encryptEnvelope(dek, keyOrRing, {
      ...options,
      context: options.context ?? options.purpose ?? DEK_WRAP_CONTEXT,
    });
  } finally {
    dek.fill(0);
  }
}

/**
 * Unwraps and authenticates a DEK, enforcing the key-wrapping domain by default.
 *
 * @param {Uint8Array} wrappedKey
 * @param {Uint8Array | string | KeyRing} keyOrRing
 * @param {{ keyId?: string, context?: string, expectedContext?: string,
 *   purpose?: string }} [options]
 * @returns {Buffer}
 */
export function unwrapKey(wrappedKey, keyOrRing, options = {}) {
  assertObject(options, 'key unwrapping options');
  const expectedContext = options.expectedContext ?? options.context ?? options.purpose ?? DEK_WRAP_CONTEXT;
  const dek = decryptEnvelope(wrappedKey, keyOrRing, { ...options, expectedContext });
  return encryptionKey(dek, 'unwrapped dataKey');
}

/**
 * Decrypts only a wrapped DEK and encrypts that same DEK under a new key version.
 * The third argument may be a destination key/ring or an options object for
 * rotation within the source ring.
 *
 * @param {Uint8Array} wrappedKey
 * @param {Uint8Array | string | KeyRing} sourceKeyOrRing
 * @param {Uint8Array | string | KeyRing | object} [destinationOrOptions]
 * @param {{ sourceKeyId?: string, targetKeyId?: string, keyId?: string,
 *   activeKeyId?: string, context?: string, expectedContext?: string,
 *   purpose?: string, randomBytes?: (length: number) => Uint8Array }} [options]
 * @returns {Buffer}
 */
export function rewrapKey(wrappedKey, sourceKeyOrRing, destinationOrOptions = {}, options = {}) {
  let destinationKeyOrRing = sourceKeyOrRing;
  if (destinationOrOptions instanceof KeyRing || destinationOrOptions instanceof Uint8Array
    || typeof destinationOrOptions === 'string') {
    destinationKeyOrRing = destinationOrOptions;
  } else {
    options = destinationOrOptions;
  }
  assertObject(options, 'key rewrapping options');
  const dek = unwrapKey(wrappedKey, sourceKeyOrRing, {
    keyId: options.sourceKeyId,
    context: options.context,
    expectedContext: options.expectedContext,
    purpose: options.purpose,
  });
  try {
    return wrapKey(dek, destinationKeyOrRing, {
      ...options,
      keyId: options.targetKeyId ?? options.keyId,
    });
  } finally {
    dek.fill(0);
  }
}

/**
 * Returns true only when a non-empty iterable of envelopes all authenticate and
 * decrypt. This checks retained historical and newly active key versions.
 *
 * @param {Iterable<Uint8Array>} envelopes
 * @param {Uint8Array | string | KeyRing} keyOrRing
 * @param {object} [options]
 * @returns {boolean}
 */
export function verifyKeyRotation(envelopes, keyOrRing, options = {}) {
  try {
    assertObject(options, 'key rotation verification options');
    if (envelopes === null || envelopes === undefined
      || typeof envelopes[Symbol.iterator] !== 'function') return false;
    let count = 0;
    for (const envelope of envelopes) {
      decryptEnvelope(envelope, keyOrRing, options);
      count += 1;
    }
    return count > 0;
  } catch {
    return false;
  }
}

export const wrapDEK = wrapKey;
export const unwrapDEK = unwrapKey;
export const rewrapDEK = rewrapKey;
export const wrapDataKey = wrapKey;
export const unwrapDataKey = unwrapKey;
export const rewrapDataKey = rewrapKey;

/** @param {Uint8Array} envelope @param {Buffer} key @param {object} metadata */
function decryptWithMetadata(envelope, key, metadata) {
  const bytes = Buffer.from(envelope.buffer, envelope.byteOffset, envelope.byteLength);
  const nonce = bytes.subarray(metadata.nonceOffset, metadata.ciphertextOffset);
  const ciphertext = bytes.subarray(metadata.ciphertextOffset, metadata.tagOffset);
  const tag = bytes.subarray(metadata.tagOffset, metadata.envelopeLength);
  const aad = bytes.subarray(0, metadata.ciphertextOffset);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(aad, { plaintextLength: ciphertext.byteLength });
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plain;
  } catch (error) {
    throw new EnvelopeAuthenticationError();
  }
}

/**
 * A versioned key ring. Rotation changes only the encryption key; historical
 * keys remain available for decryption until explicitly removed.
 */
export class KeyRing {
  /**
   * @param {Array<{ id?: string, keyId?: string, key: Uint8Array | string }> |
   *   Record<string, Uint8Array | string> | Uint8Array |
   *   { keys?: Array<object> | Record<string, Uint8Array | string>,
   *     key?: Uint8Array | string, keyId?: string, activeKeyId?: string,
   *     randomBytes?: (length: number) => Uint8Array }} [keys]
   * @param {{ activeKeyId?: string, randomBytes?: (length: number) => Uint8Array }} [options]
   */
  constructor(keys = [], options = {}) {
    if (keys !== null && typeof keys === 'object' && !Array.isArray(keys)
      && !(keys instanceof Uint8Array)
      && ('keys' in keys || 'key' in keys || 'activeKeyId' in keys || 'randomBytes' in keys)) {
      options = keys;
      keys = options.keys ?? (options.key === undefined ? [] : [{
        id: options.keyId ?? options.activeKeyId ?? 'default',
        key: options.key,
      }]);
    }
    assertObject(options, 'KeyRing options');
    this._keys = new Map();
    this._retired = new Set();
    this._activeKeyId = null;
    this.randomBytes = options.randomBytes ?? randomBytes;
    if (typeof this.randomBytes !== 'function') throw new TypeError('randomBytes must be a function');

    if (keys instanceof Uint8Array || typeof keys === 'string') {
      keys = [{ id: options.activeKeyId ?? 'default', key: keys }];
    } else if (!Array.isArray(keys) && keys !== null && typeof keys === 'object') {
      keys = Object.entries(keys).map(([id, key]) => ({ id, key }));
    }
    if (!Array.isArray(keys)) throw new TypeError('KeyRing keys must be an array, record, or key');
    for (const entry of keys) {
      assertObject(entry, 'KeyRing entry');
      this.addKey(entry.id ?? entry.keyId, entry.key, { activate: false });
    }
    const requestedActive = options.activeKeyId ?? this._keys.keys().next().value;
    if (requestedActive !== undefined) {
      if (!this._keys.has(requestedActive)) throw new KeyNotFoundError(requestedActive);
      this._activeKeyId = requestedActive;
    }
    if (this._keys.size === 0) this.addKey('key-1', generateKey(), { activate: true });
  }

  get activeKeyId() { return this._activeKeyId; }
  get size() { return this._keys.size; }
  get keyIds() { return Object.freeze([...this._keys.keys()]); }
  get keys() {
    return Object.freeze([...this._keys].map(([id]) => Object.freeze({ id, active: id === this._activeKeyId })));
  }

  /** @param {string} keyId @returns {boolean} */
  has(keyId) { return this._keys.has(keyId); }

  /** @param {string} [keyId] @returns {Readonly<{ id: string, active: boolean }>} */
  getKeyMetadata(keyId = this._activeKeyId) {
    if (!this._keys.has(keyId)) throw new KeyNotFoundError(keyId);
    return Object.freeze({ id: keyId, active: keyId === this._activeKeyId });
  }

  /** @param {string} keyId @returns {Buffer} */
  getKey(keyId) {
    const key = this._keys.get(keyId);
    if (key === undefined) throw new KeyNotFoundError(keyId);
    if (this._retired.has(keyId)) throw new KeyRetiredError(keyId);
    return Buffer.from(key);
  }

  /** @param {string} keyId @returns {boolean} */
  isRetired(keyId) { return this._retired.has(keyId); }

  /**
   * @param {string | { id?: string, keyId?: string, key: Uint8Array | string,
   *   activate?: boolean }} keyId
   * @param {Uint8Array | string} [key]
   * @param {{ activate?: boolean }} [options]
   * @returns {string}
   */
  addKey(keyId, key, options = {}) {
    if (keyId !== null && typeof keyId === 'object') {
      const entry = keyId;
      key = entry.key;
      options = { activate: entry.activate, ...options };
      keyId = entry.id ?? entry.keyId;
    }
    keyId = headerText(keyId, 'keyId');
    assertObject(options, 'addKey options');
    if (this._keys.has(keyId)) throw new EnvelopeError(`Key already exists: ${keyId}`, 'DUPLICATE_KEY');
    this._keys.set(keyId, encryptionKey(key));
    if (options.activate !== false || this._activeKeyId === null) this._activeKeyId = keyId;
    return keyId;
  }

  /** @param {string} keyId @param {Uint8Array | string} [key] @returns {string} */
  rotate(keyId, key = generateKey()) {
    return this.addKey(keyId, key, { activate: true });
  }

  /** @param {string} keyId @returns {KeyRing} */
  activate(keyId) {
    if (!this._keys.has(keyId)) throw new KeyNotFoundError(keyId);
    if (this._retired.has(keyId)) throw new KeyRetiredError(keyId);
    this._activeKeyId = keyId;
    return this;
  }

  /**
   * Retires a non-active version. Retired keys remain identified in metadata but
   * cannot encrypt, decrypt, unwrap, or become active again.
   *
   * @param {string} keyId @returns {KeyRing}
   */
  retire(keyId) {
    if (!this._keys.has(keyId)) throw new KeyNotFoundError(keyId);
    if (keyId === this._activeKeyId) {
      throw new EnvelopeError('The active encryption key cannot be retired', 'ACTIVE_KEY');
    }
    this._retired.add(keyId);
    return this;
  }

  retireKey(...args) { return this.retire(...args); }

  /** @param {string} keyId @returns {boolean} */
  removeKey(keyId) {
    if (keyId === this._activeKeyId) {
      throw new EnvelopeError('The active encryption key cannot be removed', 'ACTIVE_KEY');
    }
    const removed = this._keys.delete(keyId);
    if (removed) this._retired.delete(keyId);
    return removed;
  }

  /** @param {Uint8Array | string} plaintext @param {object} [options] @returns {Buffer} */
  encrypt(plaintext, options = {}) {
    assertObject(options, 'encryption options');
    const keyId = options.keyId ?? options.activeKeyId ?? this._activeKeyId;
    const key = this._keys.get(keyId);
    if (key === undefined) throw new KeyNotFoundError(keyId);
    if (this._retired.has(keyId)) throw new KeyRetiredError(keyId);
    return encryptWithKey(plaintext, key, keyId, {
      ...options,
      randomBytes: options.randomBytes ?? this.randomBytes,
    });
  }

  /** @param {Uint8Array} envelope @param {object} [options] @returns {Buffer} */
  decrypt(envelope, options = {}) {
    assertObject(options, 'decryption options');
    const metadata = parseEnvelopeMetadata(envelope);
    const expectedContext = options.expectedContext ?? options.context ?? options.purpose;
    if (expectedContext !== undefined && metadata.context !== expectedContext) {
      throw new EnvelopeAuthenticationError('Envelope storage context does not match');
    }
    if (options.keyId !== undefined && metadata.keyId !== options.keyId) {
      throw new EnvelopeAuthenticationError('Envelope key ID does not match the expected key');
    }
    const key = this._keys.get(metadata.keyId);
    if (key === undefined) throw new KeyNotFoundError(metadata.keyId);
    if (this._retired.has(metadata.keyId)) throw new KeyRetiredError(metadata.keyId);
    return decryptWithMetadata(envelope, key, metadata);
  }

  wrapKey(dataKey, options = {}) { return wrapKey(dataKey, this, options); }
  unwrapKey(wrappedKey, options = {}) { return unwrapKey(wrappedKey, this, options); }

  rewrapKey(wrappedKey, destinationOrOptions = {}, options = {}) {
    return rewrapKey(wrappedKey, this, destinationOrOptions, options);
  }

  verify(envelopes, options = {}) { return verifyKeyRotation(envelopes, this, options); }

  toJSON() {
    return { activeKeyId: this._activeKeyId, keys: this.keys };
  }
}

export class EnvelopeCrypto {
  /** @param {ConstructorParameters<typeof KeyRing>[0] | KeyRing} [keys] @param {object} [options] */
  constructor(keys = [], options = {}) {
    this.keyRing = keys instanceof KeyRing ? keys : new KeyRing(keys, options);
  }

  get activeKeyId() { return this.keyRing.activeKeyId; }
  addKey(...args) { return this.keyRing.addKey(...args); }
  rotate(...args) { return this.keyRing.rotate(...args); }
  activate(...args) { return this.keyRing.activate(...args); }
  retire(...args) { return this.keyRing.retire(...args); }
  retireKey(...args) { return this.keyRing.retire(...args); }
  isRetired(...args) { return this.keyRing.isRetired(...args); }
  encrypt(...args) { return this.keyRing.encrypt(...args); }
  decrypt(...args) { return this.keyRing.decrypt(...args); }
  wrapKey(...args) { return this.keyRing.wrapKey(...args); }
  unwrapKey(...args) { return this.keyRing.unwrapKey(...args); }
  rewrapKey(...args) { return this.keyRing.rewrapKey(...args); }
  verify(...args) { return this.keyRing.verify(...args); }
}

/** @param {ConstructorParameters<typeof KeyRing>[0]} [keys] @param {object} [options] */
export function createKeyRing(keys = [], options = {}) {
  return new KeyRing(keys, options);
}

export const encryptPayload = encryptEnvelope;
export const decryptPayload = decryptEnvelope;
export default EnvelopeCrypto;
