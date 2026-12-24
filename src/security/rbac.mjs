// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  scrypt,
  sign,
  timingSafeEqual,
  verify,
} from 'node:crypto';
import { createReadStream } from 'node:fs';
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { TextDecoder } from 'node:util';

export const PERMISSIONS = Object.freeze([
  'kv:read',
  'kv:write',
  'sql:query',
  'sql:write',
  'tsdb:query',
  'tsdb:ingest',
  'stats:read',
  'admin:compact',
]);
export const GAME_PERMISSIONS = Object.freeze(['game:read', 'game:write', 'game:trade']);
export const WILDCARD_PERMISSION = '*';
export const GENESIS_HASH = '0'.repeat(64);
export const DEFAULT_SESSION_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_AUDIT_CAPACITY = 1000;

const PERMISSION_SET = new Set([...PERMISSIONS, ...GAME_PERMISSIONS, WILDCARD_PERMISSION]);
const AUDIT_ENTRY_KEYS = Object.freeze([
  'sequence', 'timestamp', 'actor', 'action', 'resource', 'outcome',
  'details', 'previousHash', 'hash',
]);
const MAX_SCRYPT_COST = 1_048_576;

export class SecurityError extends Error {
  /** @param {string} message @param {string} [code] */
  constructor(message, code = 'SECURITY_ERROR') {
    super(message);
    this.name = 'SecurityError';
    this.code = code;
  }
}

export class AuthenticationError extends SecurityError {
  /** @param {string} [message] */
  constructor(message = 'Invalid username or password') {
    super(message, 'AUTHENTICATION_FAILED');
    this.name = 'AuthenticationError';
  }
}

export class AuthorizationError extends SecurityError {
  /** @param {string} username @param {string} permission @param {string} [key] */
  constructor(username, permission, key) {
    super(`Permission ${permission} denied for ${username}`, 'PERMISSION_DENIED');
    this.name = 'AuthorizationError';
    this.username = username;
    this.permission = permission;
    this.key = key;
  }
}

export class TokenError extends SecurityError {
  /** @param {string} message @param {string} [code] */
  constructor(message, code = 'INVALID_TOKEN') {
    super(message, code);
    this.name = 'TokenError';
  }
}

export class AuditIntegrityError extends SecurityError {
  /** @param {string} message @param {{ lineNumber?: number, reason?: string }} [details] */
  constructor(message, details = {}) {
    super(message, 'AUDIT_INTEGRITY_FAILED');
    this.name = 'AuditIntegrityError';
    this.lineNumber = details.lineNumber ?? null;
    this.reason = details.reason ?? null;
  }
}

/** @param {unknown} value @param {string} name */
function assertObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

/** @param {unknown} value @param {string} name @returns {Buffer} */
function toBuffer(value, name) {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }
  throw new TypeError(`${name} must be a string, Buffer, or Uint8Array`);
}

/** @param {unknown} value @param {string} name @param {number} minimum @param {number} maximum */
function integerOption(value, name, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
}

/** @param {unknown} value @param {string} name @returns {string} */
function safeName(value, name) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128
    || value.trim() !== value || /[\x00-\x1f\x7f]/.test(value)) {
    throw new TypeError(`${name} must be a non-empty, trimmed string without control characters`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {string} */
function permissionName(value, name = 'permission') {
  if (typeof value !== 'string' || !PERMISSION_SET.has(value)) {
    throw new RangeError(`${name} must be one of ${[...PERMISSION_SET].join(', ')}`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {string} */
function keyPattern(value, name = 'keyPattern') {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
    throw new TypeError(`${name} must be a non-empty string no longer than 4096 characters`);
  }
  return value;
}

/**
 * Matches a complete key against a glob. '*' matches any sequence and '?'
 * matches one UTF-16 code unit. A backslash escapes the following character.
 *
 * @param {string} pattern
 * @param {string} key
 * @returns {boolean}
 */
export function matchesKeyPattern(pattern, key) {
  keyPattern(pattern);
  if (typeof key !== 'string') throw new TypeError('key must be a string');
  const tokens = [];
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === '*') {
      if (tokens.at(-1) !== '*') tokens.push('*');
    } else if (character === '?') {
      tokens.push('?');
    } else {
      if (character === '\\' && index + 1 < pattern.length) index += 1;
      tokens.push(pattern[index]);
    }
  }
  let patternIndex = 0;
  let keyIndex = 0;
  let starIndex = -1;
  let starKeyIndex = 0;
  while (keyIndex < key.length) {
    const token = tokens[patternIndex];
    if (token !== undefined && token !== '*' && (token === '?' || token === key[keyIndex])) {
      patternIndex += 1;
      keyIndex += 1;
    } else if (token === '*') {
      starIndex = patternIndex;
      starKeyIndex = keyIndex;
      patternIndex += 1;
    } else if (starIndex >= 0) {
      starKeyIndex += 1;
      patternIndex = starIndex + 1;
      keyIndex = starKeyIndex;
    } else {
      return false;
    }
  }
  while (tokens[patternIndex] === '*') patternIndex += 1;
  return patternIndex === tokens.length;
}

export const keyMatchesPattern = matchesKeyPattern;

/**
 * @param {{ N?: number, cost?: number, r?: number, blockSize?: number,
 *   p?: number, parallelization?: number, keyLength?: number,
 *   maxmem?: number }} [options]
 */
function scryptOptions(options = {}) {
  const N = options.N ?? options.cost ?? 16_384;
  const r = options.r ?? options.blockSize ?? 8;
  const p = options.p ?? options.parallelization ?? 1;
  const keyLength = options.keyLength ?? 32;
  integerOption(N, 'scrypt N', 2, MAX_SCRYPT_COST);
  if ((N & (N - 1)) !== 0) throw new RangeError('scrypt N must be a power of two');
  integerOption(r, 'scrypt r', 1, 32);
  integerOption(p, 'scrypt p', 1, 16);
  integerOption(keyLength, 'scrypt keyLength', 16, 64);
  const minimumMemory = 128 * N * r + 128 * r * p + 1024 * 1024;
  const maxmem = options.maxmem ?? Math.max(64 * 1024 * 1024, minimumMemory);
  integerOption(maxmem, 'scrypt maxmem', minimumMemory, 2 * 1024 * 1024 * 1024);
  return { N, r, p, keyLength, maxmem };
}

/** @param {Buffer} secret @param {Buffer} salt @param {object} options @returns {Promise<Buffer>} */
function runScrypt(secret, salt, options) {
  return new Promise((resolve, reject) => {
    scrypt(secret, salt, options.keyLength, options, (error, derived) => {
      if (error) reject(error);
      else resolve(Buffer.from(derived));
    });
  });
}

/**
 * Hashes a password using scrypt and a random salt. The returned PHC-like
 * string includes every parameter needed for verification.
 *
 * @param {Uint8Array | string} password
 * @param {{ salt?: Uint8Array | string, N?: number, cost?: number,
 *   r?: number, blockSize?: number, p?: number, parallelization?: number,
 *   keyLength?: number, maxmem?: number }} [options]
 * @returns {Promise<string>}
 */
export async function hashPassword(password, options = {}) {
  assertObject(options, 'password options');
  const secret = toBuffer(password, 'password');
  if (secret.byteLength === 0 || secret.byteLength > 4096) {
    throw new RangeError('password must contain between 1 and 4096 bytes');
  }
  const parameters = scryptOptions(options);
  const salt = options.salt === undefined ? randomBytes(16) : toBuffer(options.salt, 'password salt');
  if (salt.byteLength < 16 || salt.byteLength > 1024) {
    throw new RangeError('password salt must contain between 16 and 1024 bytes');
  }
  const derived = await runScrypt(secret, salt, parameters);
  return `scrypt-v1$N=${parameters.N},r=${parameters.r},p=${parameters.p}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

/** @param {string} encoded */
function parsePasswordHash(encoded) {
  if (typeof encoded !== 'string') return null;
  const match = /^scrypt-v1\$N=(\d+),r=(\d+),p=(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(encoded);
  if (match === null) return null;
  try {
    const parameters = scryptOptions({ N: Number(match[1]), r: Number(match[2]), p: Number(match[3]) });
    const salt = Buffer.from(match[4], 'base64url');
    const expected = Buffer.from(match[5], 'base64url');
    if (salt.toString('base64url') !== match[4] || expected.toString('base64url') !== match[5]
      || salt.byteLength < 16 || salt.byteLength > 1024
      || expected.byteLength < 16 || expected.byteLength > 64) return null;
    return { parameters, salt, expected };
  } catch {
    return null;
  }
}

/**
 * Verifies a password with scrypt and a timing-safe digest comparison.
 * Malformed encoded hashes return false.
 *
 * @param {Uint8Array | string} password
 * @param {string} encoded
 * @returns {Promise<boolean>}
 */
export async function verifyPassword(password, encoded) {
  const parsed = parsePasswordHash(encoded);
  if (parsed === null) return false;
  let secret;
  try {
    secret = toBuffer(password, 'password');
  } catch {
    return false;
  }
  if (secret.byteLength === 0 || secret.byteLength > 4096) return false;
  const parameters = { ...parsed.parameters, keyLength: parsed.expected.byteLength };
  const actual = await runScrypt(secret, parsed.salt, parameters);
  return actual.byteLength === parsed.expected.byteLength
    && timingSafeEqual(actual, parsed.expected);
}

/** @returns {{ publicKey: string, privateKey: string }} PEM encoded Ed25519 keys. */
export function generateEd25519KeyPair() {
  return generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

/** @param {string} segment @returns {Buffer} */
function decodeBase64Url(segment) {
  if (typeof segment !== 'string' || segment.length === 0 || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new TokenError('Token contains invalid base64url data');
  }
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.toString('base64url') !== segment) throw new TokenError('Token base64url is not canonical');
  return bytes;
}

/** @param {string} segment @param {string} name @returns {Record<string, any>} */
function decodeTokenPart(segment, name) {
  let value;
  try {
    value = JSON.parse(decodeBase64Url(segment).toString('utf8'));
  } catch (error) {
    if (error instanceof TokenError) throw error;
    throw new TokenError(`Token ${name} is not valid JSON`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TokenError(`Token ${name} must be an object`);
  }
  return value;
}

/** @param {unknown} algorithm @returns {'HS256' | 'EdDSA'} */
function tokenAlgorithm(algorithm) {
  const normalized = String(algorithm ?? 'HS256').toLowerCase();
  if (['hs256', 'hmac', 'hmac-sha256', 'hmac-sha-256'].includes(normalized)) return 'HS256';
  if (['eddsa', 'ed25519'].includes(normalized)) return 'EdDSA';
  throw new RangeError('Token algorithm must be HS256/HMAC-SHA256 or EdDSA/Ed25519');
}

/**
 * Issues and verifies compact signed session tokens. HMAC-SHA256 and Ed25519
 * tokens use three base64url segments and standard sub/jti/iat/exp claims.
 */
export class SessionTokenManager {
  /**
   * @param {{ secret?: Uint8Array | string, algorithm?: string,
   *   privateKey?: any, publicKey?: any, ttlMs?: number, issuer?: string,
   *   clock?: () => number } | Uint8Array | string} [options]
   * @param {object} [extraOptions]
   */
  constructor(options = {}, extraOptions = {}) {
    if (typeof options === 'string' || options instanceof Uint8Array) {
      options = { ...extraOptions, secret: options };
    }
    assertObject(options, 'token options');
    this.algorithm = tokenAlgorithm(options.algorithm);
    this.issuer = options.issuer ?? 'aegis-db';
    this.ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS;
    integerOption(this.ttlMs, 'token ttlMs', 1, Number.MAX_SAFE_INTEGER);
    if (typeof this.issuer !== 'string' || this.issuer.length === 0) {
      throw new TypeError('token issuer must be a non-empty string');
    }
    this.clock = options.clock ?? Date.now;
    if (typeof this.clock !== 'function') throw new TypeError('token clock must be a function');
    this._secret = null;
    this._privateKey = null;
    this._publicKey = null;
    this._revocations = new Map();
    this._subjectTokens = new Map();

    if (this.algorithm === 'HS256') {
      this._secret = Buffer.from(toBuffer(options.secret ?? randomBytes(32), 'token secret'));
      if (this._secret.byteLength < 32) {
        throw new RangeError('HMAC token secret must contain at least 32 bytes');
      }
    } else {
      if (options.privateKey !== undefined && options.privateKey !== null) {
        this._privateKey = createPrivateKey(options.privateKey);
        if (this._privateKey.asymmetricKeyType !== 'ed25519') {
          throw new TypeError('Token private key must be Ed25519');
        }
      }
      const publicKey = options.publicKey
        ?? (this._privateKey === null ? null : createPublicKey(this._privateKey));
      if (publicKey === null) throw new TypeError('Ed25519 requires a privateKey or publicKey');
      this._publicKey = typeof publicKey === 'object' && publicKey.type === 'public'
        ? publicKey
        : createPublicKey(publicKey);
      if (this._publicKey.asymmetricKeyType !== 'ed25519') {
        throw new TypeError('Token public key must be Ed25519');
      }
    }
  }

  /**
   * @param {string} subject
   * @param {{ ttlMs?: number, expiresInMs?: number, claims?: object,
   *   roles?: string[], now?: number }} [options]
   * @returns {string}
   */
  issueToken(subject, options = {}) {
    safeName(subject, 'token subject');
    assertObject(options, 'token issue options');
    if (this.algorithm === 'EdDSA' && this._privateKey === null) {
      throw new TokenError('A private key is required to issue Ed25519 tokens', 'VERIFY_ONLY');
    }
    const now = options.now ?? this.clock();
    if (!Number.isSafeInteger(now) || now < 0) throw new RangeError('token clock must return safe milliseconds since epoch');
    const ttlMs = options.ttlMs ?? options.expiresInMs ?? this.ttlMs;
    integerOption(ttlMs, 'token ttlMs', 1, Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(now + ttlMs)) throw new RangeError('token expiration exceeds the safe timestamp range');
    const claims = { ...(options.claims ?? {}) };
    for (const reserved of ['sub', 'jti', 'iat', 'exp', 'iss']) {
      if (Object.hasOwn(claims, reserved)) throw new TypeError(`Token claim ${reserved} is reserved`);
    }
    if (options.roles !== undefined) {
      if (!Array.isArray(options.roles) || options.roles.some((role) => typeof role !== 'string')) {
        throw new TypeError('token roles must be a string array');
      }
      claims.roles = [...options.roles];
    }
    const payload = {
      ...claims,
      sub: subject,
      jti: randomUUID(),
      iat: Math.floor(now / 1000),
      exp: Math.ceil((now + ttlMs) / 1000),
      iss: this.issuer,
    };
    const header = Buffer.from(JSON.stringify({ alg: this.algorithm, typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signingInput = `${header}.${body}`;
    const signature = this._sign(signingInput).toString('base64url');
    this._rememberSubjectToken(subject, payload.jti, payload.exp);
    this._purgeRevocations(Math.floor(now / 1000));
    return `${signingInput}.${signature}`;
  }

  createToken(...args) { return this.issueToken(...args); }
  signToken(...args) { return this.issueToken(...args); }

  /** @param {string} signingInput @returns {Buffer} */
  _sign(signingInput) {
    if (this.algorithm === 'HS256') return createHmac('sha256', this._secret).update(signingInput).digest();
    return sign(null, Buffer.from(signingInput, 'ascii'), this._privateKey);
  }

  /** @param {string} signingInput @param {Buffer} signature @returns {boolean} */
  _verifySignature(signingInput, signature) {
    if (this.algorithm === 'HS256') {
      const expected = this._sign(signingInput);
      return signature.byteLength === expected.byteLength && timingSafeEqual(signature, expected);
    }
    return verify(null, Buffer.from(signingInput, 'ascii'), this._publicKey, signature);
  }

  /**
   * @param {string} token
   * @param {{ now?: number, issuer?: string }} [options]
   * @returns {Readonly<Record<string, any>>} Verified claims.
   */
  verifyToken(token, options = {}) {
    if (typeof token !== 'string') throw new TokenError('Token must be a string');
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
      throw new TokenError('Token must contain exactly three segments');
    }
    const header = decodeTokenPart(parts[0], 'header');
    if (header.alg !== this.algorithm || header.typ !== 'JWT'
      || Object.keys(header).some((key) => !['alg', 'typ'].includes(key))) {
      throw new TokenError('Token header is invalid or uses an unexpected algorithm');
    }
    const signature = decodeBase64Url(parts[2]);
    let signatureValid = false;
    try {
      signatureValid = this._verifySignature(`${parts[0]}.${parts[1]}`, signature);
    } catch {
      signatureValid = false;
    }
    if (!signatureValid) throw new TokenError('Token signature is invalid', 'INVALID_SIGNATURE');
    const payload = decodeTokenPart(parts[1], 'payload');
    if (typeof payload.sub !== 'string' || payload.sub.length === 0
      || typeof payload.jti !== 'string' || payload.jti.length === 0
      || !Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp)
      || payload.exp <= payload.iat || payload.iss !== (options.issuer ?? this.issuer)) {
      throw new TokenError('Token claims are invalid');
    }
    const now = options.now ?? this.clock();
    if (!Number.isFinite(now) || now < 0) throw new RangeError('token clock must return milliseconds since epoch');
    const nowSeconds = Math.floor(now / 1000);
    this._purgeRevocations(nowSeconds);
    if (nowSeconds >= payload.exp) throw new TokenError('Token has expired', 'TOKEN_EXPIRED');
    if (this._revocations.has(payload.jti)) {
      throw new TokenError('Token has been revoked', 'TOKEN_REVOKED');
    }
    return Object.freeze({ ...payload });
  }

  validateToken(...args) { return this.verifyToken(...args); }

  /** @param {string} token @param {object} [options] @returns {boolean} */
  isTokenValid(token, options = {}) {
    try {
      this.verifyToken(token, options);
      return true;
    } catch {
      return false;
    }
  }

  /** @param {number} nowSeconds */
  _purgeRevocations(nowSeconds) {
    for (const [jti, expiresAt] of this._revocations) {
      if (expiresAt !== null && nowSeconds >= expiresAt) this._revocations.delete(jti);
    }
    for (const [subject, tokens] of this._subjectTokens) {
      for (const [jti, expiresAt] of tokens) {
        if (nowSeconds >= expiresAt) tokens.delete(jti);
      }
      if (tokens.size === 0) this._subjectTokens.delete(subject);
    }
  }

  /** @param {string} subject @param {string} jti @param {number} expiresAt */
  _rememberSubjectToken(subject, jti, expiresAt) {
    const tokens = this._subjectTokens.get(subject) ?? new Map();
    tokens.set(jti, expiresAt);
    this._subjectTokens.set(subject, tokens);
  }

  /**
   * Revokes a token by value or JWT ID. A bare JWT ID can optionally include
   * its expiry in seconds so its revocation tombstone is eventually reclaimed.
   *
   * @param {string} tokenOrId
   * @param {{ expiresAt?: number } | number} [options]
   * @returns {boolean} True if a new revocation was recorded.
   */
  revokeToken(tokenOrId, options = {}) {
    if (typeof tokenOrId !== 'string' || tokenOrId.length === 0) {
      throw new TypeError('tokenOrId must be a non-empty string');
    }
    if (typeof options === 'number') options = { expiresAt: options };
    let jti = tokenOrId;
    let expiresAt = options.expiresAt ?? null;
    if (tokenOrId.includes('.')) {
      const parts = tokenOrId.split('.');
      if (parts.length !== 3) throw new TokenError('Token must contain exactly three segments');
      const payload = decodeTokenPart(parts[1], 'payload');
      if (typeof payload.jti !== 'string' || !Number.isSafeInteger(payload.exp)) {
        throw new TokenError('Token claims are invalid');
      }
      jti = payload.jti;
      expiresAt = payload.exp;
    }
    if (expiresAt !== null && !Number.isSafeInteger(expiresAt)) {
      throw new RangeError('revocation expiresAt must be a Unix timestamp in seconds');
    }
    const isNew = !this._revocations.has(jti);
    this._revocations.set(jti, expiresAt);
    return isNew;
  }

  revoke(...args) { return this.revokeToken(...args); }

  /** @param {string} subject @returns {number} Number of newly revoked tokens. */
  revokeSubject(subject) {
    const tokens = this._subjectTokens.get(subject);
    if (tokens === undefined) return 0;
    let count = 0;
    for (const [jti, expiresAt] of tokens) {
      if (!this._revocations.has(jti)) count += 1;
      this._revocations.set(jti, expiresAt);
    }
    return count;
  }

  revokeAllForSubject(...args) { return this.revokeSubject(...args); }
  get revokedCount() { return this._revocations.size; }
}

/** @param {unknown} value @param {Set<object>} [seen] @param {number} [depth] @returns {string} */
export function canonicalJSON(value, seen = new Set(), depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Audit details must contain finite numbers');
    return JSON.stringify(value);
  }
  if (typeof value !== 'object' || value instanceof Uint8Array || value instanceof Date) {
    throw new TypeError('Audit details must contain only JSON values');
  }
  if (depth >= 128) throw new TypeError('Audit details exceed the nesting depth limit');
  if (seen.has(value)) throw new TypeError('Audit details cannot contain cycles');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) throw new TypeError('Audit detail arrays must not be sparse');
        items.push(canonicalJSON(value[index], seen, depth + 1));
      }
      return `[${items.join(',')}]`;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Audit detail objects must be plain objects');
    }
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalJSON(value[key], seen, depth + 1)}`
    )).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/** @param {unknown} value @returns {any} */
function cloneDetails(value) {
  const cloned = JSON.parse(canonicalJSON(value));
  const freeze = (item) => {
    if (item !== null && typeof item === 'object' && !Object.isFrozen(item)) {
      for (const child of Object.values(item)) freeze(child);
      Object.freeze(item);
    }
    return item;
  };
  return freeze(cloned);
}

/** @param {object} entry @returns {string} */
export function hashAuditEntry(entry) {
  const body = {
    sequence: entry.sequence,
    timestamp: entry.timestamp,
    actor: entry.actor,
    action: entry.action,
    resource: entry.resource,
    outcome: entry.outcome,
    details: entry.details,
    previousHash: entry.previousHash,
  };
  return createHash('sha256').update(entry.previousHash).update('\n').update(canonicalJSON(body)).digest('hex');
}

/** @param {any} entry @returns {boolean} */
function validAuditEntryShape(entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const keys = Object.keys(entry).sort();
  if (keys.length !== AUDIT_ENTRY_KEYS.length
    || keys.some((key, index) => key !== [...AUDIT_ENTRY_KEYS].sort()[index])) return false;
  return Number.isSafeInteger(entry.sequence) && entry.sequence > 0
    && typeof entry.timestamp === 'string' && Number.isFinite(Date.parse(entry.timestamp))
    && typeof entry.actor === 'string' && entry.actor.length > 0
    && typeof entry.action === 'string' && entry.action.length > 0
    && (entry.resource === null || typeof entry.resource === 'string')
    && typeof entry.outcome === 'string' && entry.outcome.length > 0
    && /^[0-9a-f]{64}$/.test(entry.previousHash) && /^[0-9a-f]{64}$/.test(entry.hash);
}

/** @param {string} left @param {string} right @returns {boolean} */
function safeHashEqual(left, right) {
  if (!/^[0-9a-f]{64}$/.test(left) || !/^[0-9a-f]{64}$/.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

/**
 * Verifies sequence continuity, previous hashes, and each entry's SHA-256 hash.
 *
 * @param {Iterable<object>} entries
 * @param {{ anchorHash?: string, anchorSequence?: number }} [options]
 * @returns {boolean}
 */
export function verifyAuditChain(entries, options = {}) {
  try {
    let previousHash = options.anchorHash ?? GENESIS_HASH;
    let expectedSequence = (options.anchorSequence ?? 0) + 1;
    for (const entry of entries) {
      if (!validAuditEntryShape(entry) || entry.sequence !== expectedSequence
        || entry.previousHash !== previousHash) return false;
      canonicalJSON(entry.details);
      if (!safeHashEqual(entry.hash, hashAuditEntry(entry))) return false;
      previousHash = entry.hash;
      expectedSequence += 1;
    }
    return true;
  } catch {
    return false;
  }
}

/** @param {any} event @param {any} details @param {() => number} clock */
function normalizeAuditEvent(event, details, clock) {
  if (typeof event === 'string') {
    if (details !== null && typeof details === 'object' && !Array.isArray(details)
      && ['actor', 'action', 'resource', 'outcome', 'details', 'timestamp'].some((key) => Object.hasOwn(details, key))) {
      event = { ...details, action: event };
    } else {
      event = { action: event, details: details ?? {} };
    }
  }
  assertObject(event, 'audit event');
  const action = safeName(event.action, 'audit action');
  const actor = safeName(event.actor ?? event.username ?? 'system', 'audit actor');
  const outcome = safeName(event.outcome ?? 'success', 'audit outcome');
  if (event.resource !== undefined && event.resource !== null && typeof event.resource !== 'string') {
    throw new TypeError('audit resource must be a string or null');
  }
  const time = event.timestamp === undefined ? clock() : event.timestamp;
  const date = event.timestamp instanceof Date ? event.timestamp : new Date(time);
  if (!Number.isFinite(date.getTime())) throw new RangeError('audit timestamp is invalid');
  return {
    timestamp: date.toISOString(),
    actor,
    action,
    resource: event.resource ?? null,
    outcome,
    details: cloneDetails(event.details ?? {}),
  };
}

/** @param {number} sequence @param {string} previousHash @param {any} event @param {any} details @param {() => number} clock */
function createAuditEntry(sequence, previousHash, event, details, clock) {
  const normalized = normalizeAuditEvent(event, details, clock);
  const unsigned = { sequence, ...normalized, previousHash };
  return Object.freeze({ ...unsigned, hash: hashAuditEntry(unsigned) });
}

/** A bounded, immutable in-memory audit ring with a verifiable hash chain. */
export class AuditLog {
  /** @param {{ capacity?: number, clock?: () => number } | number} [options] */
  constructor(options = {}) {
    if (typeof options === 'number') options = { capacity: options };
    assertObject(options, 'audit options');
    this.capacity = options.capacity ?? DEFAULT_AUDIT_CAPACITY;
    integerOption(this.capacity, 'audit capacity', 1, Number.MAX_SAFE_INTEGER);
    this.clock = options.clock ?? Date.now;
    if (typeof this.clock !== 'function') throw new TypeError('audit clock must be a function');
    this._entries = [];
    this._sequence = 0;
    this._lastHash = GENESIS_HASH;
    this._anchorHash = GENESIS_HASH;
    this._anchorSequence = 0;
  }

  get size() { return this._entries.length; }
  get length() { return this._entries.length; }
  get sequence() { return this._sequence; }
  get latestHash() { return this._lastHash; }
  get headHash() { return this._lastHash; }
  get anchorHash() { return this._anchorHash; }
  get anchorSequence() { return this._anchorSequence; }
  get entries() { return Object.freeze([...this._entries]); }
  get lastEntry() { return this._entries.at(-1); }

  /** @param {object | string} event @param {object} [details] @returns {Readonly<object>} */
  append(event, details = {}) {
    const entry = createAuditEntry(this._sequence + 1, this._lastHash, event, details, this.clock);
    this._sequence = entry.sequence;
    this._lastHash = entry.hash;
    this._entries.push(entry);
    if (this._entries.length > this.capacity) {
      const evicted = this._entries.shift();
      this._anchorHash = evicted.hash;
      this._anchorSequence = evicted.sequence;
    }
    return entry;
  }

  record(...args) { return this.append(...args); }
  toArray() { return this.entries; }
  [Symbol.iterator]() { return this._entries[Symbol.iterator](); }

  /** @returns {boolean} */
  verify() {
    return verifyAuditChain(this._entries, {
      anchorHash: this._anchorHash,
      anchorSequence: this._anchorSequence,
    });
  }

  verifyIntegrity() { return this.verify(); }

  verifyOrThrow() {
    if (!this.verify()) throw new AuditIntegrityError('Audit ring hash-chain verification failed');
    return true;
  }

  toJSON() { return this.toArray(); }
}

/**
 * Streams newline-delimited audit records without buffering the whole file,
 * splitting on LF and decoding incrementally so multi-byte UTF-8 sequences
 * that straddle read chunks are preserved.
 *
 * @param {string} filePath
 * @returns {AsyncGenerator<string>}
 */
async function* readAuditLines(filePath) {
  const stream = createReadStream(filePath);
  const decoder = new TextDecoder('utf-8');
  let pending = '';
  let lineNumber = 0;
  try {
    for await (const chunk of stream) {
      pending += decoder.decode(chunk, { stream: true });
      let newline = pending.indexOf('\n');
      while (newline >= 0) {
        lineNumber += 1;
        yield pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        newline = pending.indexOf('\n');
      }
    }
  } finally {
    stream.destroy();
  }
  pending += decoder.decode();
  if (pending.length > 0) {
    throw new AuditIntegrityError(`Audit file is truncated at line ${lineNumber + 1}: partial record`, {
      lineNumber: lineNumber + 1,
      reason: 'truncated',
    });
  }
}

/**
 * Streams verified audit entries from an NDJSON file, checking record shape,
 * sequence continuity, previous-hash linkage, and SHA-256 integrity one line
 * at a time so opening or verifying a log bounds memory to a single record
 * rather than the whole file.
 *
 * @param {string} filePath
 * @returns {AsyncGenerator<{ entry: object, length: number }>}
 */
async function* streamAuditEntries(filePath) {
  let previousHash = GENESIS_HASH;
  let expectedSequence = 1;
  let lineNumber = 0;
  for await (const line of readAuditLines(filePath)) {
    lineNumber += 1;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new AuditIntegrityError(`Audit file contains malformed JSON at line ${lineNumber}`, {
        lineNumber,
        reason: 'malformed-json',
      });
    }
    try {
      let reason = null;
      if (!validAuditEntryShape(parsed)) reason = 'invalid-entry';
      else if (parsed.sequence !== expectedSequence) reason = 'sequence';
      else if (parsed.previousHash !== previousHash) reason = 'chain';
      else if (!safeHashEqual(parsed.hash, hashAuditEntry(parsed))) reason = 'hash';
      if (reason !== null) {
        throw new AuditIntegrityError(`Audit file hash-chain verification failed at line ${lineNumber}`, {
          lineNumber,
          reason,
        });
      }
    } catch (error) {
      if (error instanceof AuditIntegrityError) throw error;
      throw new AuditIntegrityError(`Audit file hash-chain verification failed at line ${lineNumber}`, {
        lineNumber,
        reason: 'invalid-entry',
      });
    }
    previousHash = parsed.hash;
    expectedSequence += 1;
    yield {
      entry: Object.freeze({ ...parsed, details: cloneDetails(parsed.details) }),
      length: Buffer.byteLength(line, 'utf8') + 1,
      lineNumber,
    };
  }
}

/**
 * Verifies an audit file and retains the first failing line and verified prefix.
 * File-system and integrity failures are reported rather than thrown.
 *
 * @param {string} filePath
 * @returns {Promise<Readonly<{ valid: boolean, entries: number,
 *   lineNumber: number | null, reason: string | null, message: string | null,
 *   headHash: string }>>}
 */
export async function verifyAuditFileDetailed(filePath) {
  let entries = 0;
  let headHash = GENESIS_HASH;
  try {
    for await (const { entry } of streamAuditEntries(filePath)) {
      entries += 1;
      headHash = entry.hash;
    }
    return Object.freeze({
      valid: true,
      entries,
      lineNumber: null,
      reason: null,
      message: null,
      headHash,
    });
  } catch (error) {
    return Object.freeze({
      valid: false,
      entries,
      lineNumber: error?.lineNumber ?? null,
      reason: error?.reason ?? error?.code ?? 'VERIFICATION_FAILED',
      message: error instanceof Error ? error.message : String(error),
      headHash,
    });
  }
}

/** @param {string} filePath @returns {Promise<boolean>} */
export async function verifyAuditFile(filePath) {
  return (await verifyAuditFileDetailed(filePath)).valid;
}

/**
 * An append-only NDJSON audit writer. Every append is serialized, optionally
 * fsynced, chained to the on-disk predecessor, and mirrored in an immutable ring.
 */
export class AuditFileWriter {
  /**
   * Prefer AuditFileWriter.open(), which waits for existing-chain validation.
   * @param {string} filePath
   * @param {{ capacity?: number, clock?: () => number, sync?: boolean }} [options]
   */
  constructor(filePath, options = {}) {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      throw new TypeError('audit filePath must be a non-empty string');
    }
    assertObject(options, 'audit file options');
    this.filePath = filePath;
    this.capacity = options.capacity ?? DEFAULT_AUDIT_CAPACITY;
    integerOption(this.capacity, 'audit capacity', 1, Number.MAX_SAFE_INTEGER);
    this.clock = options.clock ?? Date.now;
    this.sync = options.sync ?? true;
    if (typeof this.clock !== 'function' || typeof this.sync !== 'boolean') {
      throw new TypeError('audit clock must be a function and sync must be boolean');
    }
    this._handle = null;
    this._entries = [];
    this._sequence = 0;
    this._lastHash = GENESIS_HASH;
    this._anchorHash = GENESIS_HASH;
    this._anchorSequence = 0;
    this._closing = false;
    this._closePromise = null;
    this._offset = 0;
    this._poisoned = null;
    this._ready = this._initialize();
    this._queue = this._ready;
  }

  /** @param {string} filePath @param {object} [options] @returns {Promise<AuditFileWriter>} */
  static async open(filePath, options = {}) {
    const writer = new AuditFileWriter(filePath, options);
    await writer._ready;
    return writer;
  }

  async _initialize() {
    await fs.mkdir(dirname(this.filePath), { recursive: true });
    let exists = true;
    try {
      for await (const { entry, length } of streamAuditEntries(this.filePath)) {
        this._offset += length;
        this._sequence = entry.sequence;
        this._lastHash = entry.hash;
        this._remember(entry);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      exists = false;
    }
    this._handle = await fs.open(this.filePath, exists ? 'r+' : 'w+', 0o600);
  }

  /** @param {object} entry */
  _remember(entry) {
    this._entries.push(entry);
    if (this._entries.length > this.capacity) {
      const evicted = this._entries.shift();
      this._anchorHash = evicted.hash;
      this._anchorSequence = evicted.sequence;
    }
  }

  get size() { return this._entries.length; }
  get length() { return this._entries.length; }
  get sequence() { return this._sequence; }
  get latestHash() { return this._lastHash; }
  get headHash() { return this._lastHash; }
  get entries() { return Object.freeze([...this._entries]); }
  get closed() { return this._closePromise !== null; }
  get lastEntry() { return this._entries.at(-1); }
  toArray() { return this.entries; }
  [Symbol.iterator]() { return this._entries[Symbol.iterator](); }

  /** @param {object | string} event @param {object} [details] @returns {Promise<Readonly<object>>} */
  append(event, details = {}) {
    if (this._closing) return Promise.reject(new Error('Audit file writer is closed'));
    const result = this._queue.then(async () => {
      if (this._poisoned !== null) throw this._poisoned;
      const entry = createAuditEntry(this._sequence + 1, this._lastHash, event, details, this.clock);
      const line = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8');
      try {
        let written = 0;
        while (written < line.length) {
          const { bytesWritten } = await this._handle.write(
            line, written, line.length - written, this._offset + written,
          );
          if (bytesWritten === 0) throw new Error('Audit append made no forward progress');
          written += bytesWritten;
        }
        if (this.sync) await this._handle.sync();
      } catch (error) {
        try {
          await this._handle.truncate(this._offset);
          if (this.sync) await this._handle.sync();
        } catch (rollbackError) {
          this._poisoned = new AggregateError(
            [error, rollbackError],
            'Audit append failed and its partial record could not be rolled back',
          );
          throw this._poisoned;
        }
        throw error;
      }
      this._offset += line.length;
      this._sequence = entry.sequence;
      this._lastHash = entry.hash;
      this._remember(entry);
      return entry;
    });
    this._queue = result.then(() => undefined, () => undefined);
    return result;
  }

  record(...args) { return this.append(...args); }

  async verify() {
    await this._queue;
    return verifyAuditFile(this.filePath);
  }

  verifyIntegrity() { return this.verify(); }

  async verifyOrThrow() {
    if (!await this.verify()) throw new AuditIntegrityError('Audit file hash-chain verification failed');
    return true;
  }

  async close() {
    if (this._closePromise !== null) return this._closePromise;
    this._closing = true;
    const closing = (async () => {
      await this._ready;
      await this._queue;
      await this._handle.close();
    })();
    this._closePromise = closing;
    try {
      await closing;
    } catch (error) {
      if (this._closePromise === closing) this._closePromise = null;
      throw error;
    }
  }
}

/**
 * @param {string | string[]} permissions
 * @param {object} options
 * @returns {Array<Readonly<{ permission: string, keyPattern: string, prefix: boolean }>>}
 */
function normalizeGrants(permissions, options = {}) {
  if (typeof permissions === 'string') permissions = [permissions];
  if (!Array.isArray(permissions)) throw new TypeError('permissions must be a string or array');
  const globalScopes = normalizeScopes(options);
  const grants = [];
  for (const item of permissions) {
    if (typeof item === 'string') {
      const permission = permissionName(item);
      for (const scope of globalScopes ?? [{ keyPattern: '*', prefix: false }]) {
        grants.push(Object.freeze({ permission, ...scope }));
      }
      continue;
    }
    assertObject(item, 'permission grant');
    const permission = permissionName(item.permission);
    let scopes;
    if (item.keyPatterns !== undefined || item.keyPrefixes !== undefined) {
      scopes = normalizeScopes(item);
    } else if (item.keyPrefix !== undefined || item.prefix !== undefined) {
      scopes = [{ keyPattern: keyPattern(item.keyPrefix ?? item.prefix, 'keyPrefix'), prefix: true }];
    } else {
      const pattern = item.keyPattern ?? item.resource ?? '*';
      scopes = [{ keyPattern: keyPattern(pattern), prefix: false }];
    }
    for (const scope of scopes) grants.push(Object.freeze({ permission, ...scope }));
  }
  return grants;
}

/** @param {object} options @returns {Array<{ keyPattern: string, prefix: boolean }> | null} */
function normalizeScopes(options) {
  const scopes = [];
  let scoped = false;
  if (options.keyPatterns !== undefined) {
    scoped = true;
    const patterns = typeof options.keyPatterns === 'string' ? [options.keyPatterns] : options.keyPatterns;
    if (!Array.isArray(patterns)) throw new TypeError('keyPatterns must be a string or array');
    for (const pattern of patterns) scopes.push({ keyPattern: keyPattern(pattern), prefix: false });
  }
  if (options.keyPrefixes !== undefined) {
    scoped = true;
    const prefixes = typeof options.keyPrefixes === 'string' ? [options.keyPrefixes] : options.keyPrefixes;
    if (!Array.isArray(prefixes)) throw new TypeError('keyPrefixes must be a string or array');
    for (const prefix of prefixes) scopes.push({ keyPattern: keyPattern(prefix, 'keyPrefix'), prefix: true });
  }
  return scoped ? scopes : null;
}

/** @param {{ keyPattern: string, prefix: boolean }} scope @param {string | undefined} key */
function scopeMatches(scope, key) {
  if (key === undefined) return !scope.prefix && scope.keyPattern === '*';
  if (typeof key !== 'string') throw new TypeError('key must be a string');
  return scope.prefix ? key.startsWith(scope.keyPattern) : matchesKeyPattern(scope.keyPattern, key);
}

/** @param {object} grant @param {string | undefined} key @param {string} permission */
function grantMatches(grant, key, permission) {
  if (grant.permission !== WILDCARD_PERMISSION && grant.permission !== permission) return false;
  return scopeMatches(grant, key);
}

/**
 * User/role management, scoped authorization, password authentication, and
 * session tokens. Password hashes and raw keys are never exposed by getUser().
 */
export class RBAC {
  /**
   * @param {{ scrypt?: object, tokenManager?: SessionTokenManager,
   *   tokenSecret?: Uint8Array | string, sessionSecret?: Uint8Array | string,
   *   tokenAlgorithm?: string, privateKey?: any, publicKey?: any,
   *   sessionTTLms?: number, tokenTTLms?: number, issuer?: string,
   *   clock?: () => number, auditLog?: { append: Function } }} [options]
   */
  constructor(options = {}) {
    assertObject(options, 'RBAC options');
    this._users = new Map();
    this._roles = new Map();
    this._scrypt = options.scrypt ?? {};
    this.auditLog = options.auditLog ?? null;
    if (this.auditLog !== null && typeof this.auditLog.append !== 'function') {
      throw new TypeError('auditLog must expose append()');
    }
    this.tokens = options.tokenManager ?? new SessionTokenManager({
      secret: options.tokenSecret ?? options.sessionSecret,
      algorithm: options.tokenAlgorithm,
      privateKey: options.privateKey,
      publicKey: options.publicKey,
      ttlMs: options.sessionTTLms ?? options.tokenTTLms,
      issuer: options.issuer,
      clock: options.clock,
    });
    if (typeof this.tokens.issueToken !== 'function' || typeof this.tokens.verifyToken !== 'function') {
      throw new TypeError('tokenManager must issue and verify tokens');
    }
  }

  /**
   * @param {string} name
   * @param {string | Array<string | object> | { permissions: string | Array<string | object>,
   *   keyPatterns?: string | string[], keyPrefixes?: string | string[] }} permissions
   * @param {object} [options]
   * @returns {Readonly<object>}
   */
  createRole(name, permissions = [], options = {}) {
    safeName(name, 'role name');
    if (this._roles.has(name)) throw new SecurityError(`Role already exists: ${name}`, 'DUPLICATE_ROLE');
    if (!Array.isArray(permissions) && typeof permissions === 'object' && permissions !== null) {
      options = { ...permissions, ...options };
      permissions = permissions.permissions ?? [];
    }
    const role = Object.freeze({ name, grants: Object.freeze(normalizeGrants(permissions, options)) });
    this._roles.set(name, role);
    return this.getRole(name);
  }

  addRole(...args) { return this.createRole(...args); }

  /** @param {string} name @returns {Readonly<object> | undefined} */
  getRole(name) {
    const role = this._roles.get(name);
    if (role === undefined) return undefined;
    return Object.freeze({
      name: role.name,
      permissions: Object.freeze(role.grants.map((grant) => ({ ...grant }))),
    });
  }

  /** @param {string} name @returns {boolean} */
  deleteRole(name) {
    for (const user of this._users.values()) {
      if (user.roles.has(name)) throw new SecurityError(`Role is still assigned: ${name}`, 'ROLE_IN_USE');
    }
    return this._roles.delete(name);
  }

  get roles() { return Object.freeze([...this._roles.keys()]); }
  get users() { return Object.freeze([...this._users.keys()]); }

  /**
   * @param {string} username
   * @param {Uint8Array | string} password
   * @param {Array<string | { role: string, keyPatterns?: string | string[],
   *   keyPrefixes?: string | string[] }> | object} [roles]
   * @param {{ permissions?: Array<string | object>, keyPatterns?: string | string[],
   *   keyPrefixes?: string | string[], enabled?: boolean }} [options]
   * @returns {Promise<Readonly<object>>}
   */
  async createUser(username, password, roles = [], options = {}) {
    safeName(username, 'username');
    if (!Array.isArray(roles) && roles !== null && typeof roles === 'object') {
      options = roles;
      roles = options.roles ?? [];
    }
    if (!Array.isArray(roles)) throw new TypeError('roles must be an array');
    assertObject(options, 'user options');
    if (this._users.has(username)) throw new SecurityError(`User already exists: ${username}`, 'DUPLICATE_USER');
    for (const assignment of roles) {
      const roleName = typeof assignment === 'string' ? assignment : assignment.role;
      if (!this._roles.has(roleName)) throw new RangeError(`Unknown role: ${roleName}`);
    }
    const passwordHash = await hashPassword(password, this._scrypt);
    if (this._users.has(username)) throw new SecurityError(`User already exists: ${username}`, 'DUPLICATE_USER');
    const assignments = new Map();
    for (const assignment of roles) {
      const roleName = typeof assignment === 'string' ? assignment : assignment.role;
      if (!this._roles.has(roleName)) throw new RangeError(`Unknown role: ${roleName}`);
      const scopes = typeof assignment === 'string' ? null : normalizeScopes(assignment);
      if (assignments.has(roleName)) throw new SecurityError(`Role assigned twice: ${roleName}`, 'DUPLICATE_ASSIGNMENT');
      assignments.set(roleName, Object.freeze({ role: roleName, scopes }));
    }
    this._users.set(username, {
      username,
      passwordHash,
      roles: assignments,
      grants: normalizeGrants(options.permissions ?? [], options),
      enabled: options.enabled ?? true,
    });
    return this.getUser(username);
  }

  addUser(...args) { return this.createUser(...args); }

  /** @param {string} username @returns {Readonly<object> | undefined} */
  getUser(username) {
    const user = this._users.get(username);
    if (user === undefined) return undefined;
    return Object.freeze({
      username: user.username,
      enabled: user.enabled,
      roles: Object.freeze([...user.roles.keys()]),
      permissions: Object.freeze(user.grants.map((grant) => ({ ...grant }))),
    });
  }

  /** @param {string} username @param {string} roleName @param {object} [options] */
  assignRole(username, roleName, options = {}) {
    const user = this._users.get(username);
    if (user === undefined) throw new RangeError(`Unknown user: ${username}`);
    if (!this._roles.has(roleName)) throw new RangeError(`Unknown role: ${roleName}`);
    if (user.roles.has(roleName)) throw new SecurityError(`Role assigned twice: ${roleName}`, 'DUPLICATE_ASSIGNMENT');
    user.roles.set(roleName, Object.freeze({ role: roleName, scopes: normalizeScopes(options) }));
    return this.getUser(username);
  }

  /** @param {string} username @param {string} roleName @returns {boolean} */
  revokeRole(username, roleName) {
    const user = this._users.get(username);
    if (user === undefined) return false;
    return user.roles.delete(roleName);
  }

  /** @param {string} username @param {string} permission @param {string} [key] @returns {boolean} */
  authorize(username, permission, key) {
    permissionName(permission);
    const user = this._users.get(username);
    if (user === undefined || !user.enabled) return false;
    for (const grant of user.grants) {
      if (grantMatches(grant, key, permission)) return true;
    }
    for (const assignment of user.roles.values()) {
      const role = this._roles.get(assignment.role);
      if (role === undefined) continue;
      for (const grant of role.grants) {
        if (grant.permission !== WILDCARD_PERMISSION && grant.permission !== permission) continue;
        if (!scopeMatches(grant, key)) continue;
        if (assignment.scopes === null) return true;
        for (const scope of assignment.scopes) if (scopeMatches(scope, key)) return true;
      }
    }
    return false;
  }

  hasPermission(...args) { return this.authorize(...args); }
  checkPermission(...args) { return this.authorize(...args); }
  can(...args) { return this.authorize(...args); }

  /** @param {string} username @param {string} permission @param {string} [key] */
  assertAuthorized(username, permission, key) {
    if (!this.authorize(username, permission, key)) {
      throw new AuthorizationError(username, permission, key);
    }
    return true;
  }

  /** @param {string} username @param {Uint8Array | string} password @returns {Promise<boolean>} */
  async verifyPassword(username, password) {
    const user = this._users.get(username);
    if (user !== undefined) {
      const valid = await verifyPassword(password, user.passwordHash);
      return valid && user.enabled;
    }
    const parameters = scryptOptions(this._scrypt);
    const dummySalt = Buffer.from('aegis-db-dummy-salt');
    const actual = await runScrypt(toBuffer(password, 'password'), dummySalt, parameters);
    const expected = Buffer.alloc(parameters.keyLength);
    timingSafeEqual(actual, expected);
    return false;
  }

  /** @param {string} username @param {string} action @param {string} outcome @param {object} [details] */
  async _audit(username, action, outcome, details = {}) {
    if (this.auditLog === null) return;
    await this.auditLog.append({ actor: username, action, outcome, details });
  }

  /**
   * @param {string} username
   * @param {Uint8Array | string} password
   * @param {object} [tokenOptions]
   * @returns {Promise<string>} A signed session token.
   */
  async authenticate(username, password, tokenOptions = {}) {
    let valid = false;
    let passwordHash = null;
    try {
      if (typeof username === 'string') {
        passwordHash = this._users.get(username)?.passwordHash ?? null;
        valid = await this.verifyPassword(username, password);
        const current = this._users.get(username);
        valid = valid && current !== undefined && current.enabled
          && current.passwordHash === passwordHash;
      }
    } catch {
      valid = false;
    }
    if (!valid) {
      await this._audit(typeof username === 'string' ? username : 'unknown', 'auth.login', 'failure');
      throw new AuthenticationError();
    }
    const token = this.tokens.issueToken(username, {
      ...tokenOptions,
      roles: tokenOptions.roles ?? this.getUser(username).roles,
    });
    await this._audit(username, 'auth.login', 'success');
    return token;
  }

  login(...args) { return this.authenticate(...args); }

  /** @param {string} token @param {object} [options] */
  verifySession(token, options = {}) {
    const claims = this.tokens.verifyToken(token, options);
    const user = this.getUser(claims.sub);
    if (user === undefined || !user.enabled) {
      throw new AuthenticationError('Session user is disabled or no longer exists');
    }
    return Object.freeze({ ...claims, roles: user.roles, user });
  }

  /** @param {string} token @param {string} permission @param {string} [key] @param {object} [options] */
  authorizeToken(token, permission, key, options = {}) {
    const session = this.verifySession(token, options);
    return this.authorize(session.sub, permission, key);
  }

  assertTokenAuthorized(token, permission, key, options = {}) {
    const session = this.verifySession(token, options);
    return this.assertAuthorized(session.sub, permission, key);
  }

  revokeToken(...args) { return this.tokens.revokeToken(...args); }

  /** @param {string} username @returns {number} */
  revokeUserTokens(username) { return this.tokens.revokeSubject(username); }

  /** @param {string} username @param {boolean} [enabled] */
  setUserEnabled(username, enabled) {
    const user = this._users.get(username);
    if (user === undefined) throw new RangeError(`Unknown user: ${username}`);
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be boolean');
    user.enabled = enabled;
    if (!enabled) this.revokeUserTokens(username);
    return this.getUser(username);
  }

  /** @param {string} username @param {Uint8Array | string} newPassword */
  async changePassword(username, newPassword) {
    const user = this._users.get(username);
    if (user === undefined) throw new RangeError(`Unknown user: ${username}`);
    user.passwordHash = await hashPassword(newPassword, this._scrypt);
    this.revokeUserTokens(username);
    return true;
  }

  /** @param {string} username @returns {boolean} */
  deleteUser(username) {
    const deleted = this._users.delete(username);
    if (deleted) this.revokeUserTokens(username);
    return deleted;
  }
}

export class RBACManager extends RBAC {}
export class ImmutableAuditLog extends AuditLog {}
export class AuditLogFile extends AuditFileWriter {}
export class TokenManager extends SessionTokenManager {}

/** @param {object} [options] */
export function createRBAC(options = {}) { return new RBAC(options); }
/** @param {object} [options] */
export function createTokenManager(options = {}) { return new SessionTokenManager(options); }
/** @param {object} [options] */
export function createAuditLog(options = {}) { return new AuditLog(options); }

export default RBAC;
