import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AES_256_GCM,
  ENVELOPE_MAGIC,
  ENVELOPE_VERSION,
  KEY_BYTES,
  NONCE_BYTES,
  TAG_BYTES,
  EnvelopeAuthenticationError,
  EnvelopeCrypto,
  EnvelopeFormatError,
  KeyNotFoundError,
  KeyRing,
  decryptEnvelope,
  deriveKeyHKDF,
  deriveKeyScrypt,
  encryptEnvelope,
  generateKey,
  generateSalt,
  parseEnvelopeMetadata,
} from '../src/security/envelope-crypto.mjs';
import {
  AuditFileWriter,
  AuditLog,
  AuthenticationError,
  AuthorizationError,
  GENESIS_HASH,
  PERMISSIONS,
  RBAC,
  SessionTokenManager,
  TokenError,
  canonicalJSON,
  generateEd25519KeyPair,
  hashPassword,
  matchesKeyPattern,
  verifyAuditChain,
  verifyAuditFile,
  verifyPassword,
} from '../src/security/rbac.mjs';

const FAST_SCRYPT = Object.freeze({ N: 512, r: 8, p: 1 });
const TOKEN_SECRET = Buffer.alloc(32, 0x42);

/** @param {number} length @returns {Buffer} */
function key(length = KEY_BYTES) {
  return randomBytes(length);
}

/** @param {object} [options] */
function rbac(options = {}) {
  return new RBAC({
    scrypt: FAST_SCRYPT,
    tokenSecret: TOKEN_SECRET,
    ...options,
  });
}

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-security-'));
  t.after(async () => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('HKDF-SHA256 matches RFC 5869 test case 1 and separates domains', () => {
  const derived = deriveKeyHKDF(Buffer.alloc(22, 0x0b), {
    salt: Buffer.from('000102030405060708090a0b0c', 'hex'),
    info: Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex'),
    keyLength: 42,
  });
  assert.equal(derived.toString('hex'),
    '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865');

  const salt = generateSalt();
  const first = deriveKeyHKDF('master secret', { salt, info: 'wal' });
  const second = deriveKeyHKDF('master secret', { salt, info: 'sstable' });
  assert.equal(first.length, KEY_BYTES);
  assert.equal(second.length, KEY_BYTES);
  assert.notDeepEqual(first, second);
  assert.deepEqual(first, deriveKeyHKDF('master secret', { salt, info: 'wal' }));
  assert.notDeepEqual(first, deriveKeyHKDF('master secret', { salt: generateSalt(), info: 'wal' }));
});

test('scrypt derives reproducible AES-256 keys and validates its salt and parameters', async () => {
  const salt = Buffer.from('0123456789abcdef');
  const first = await deriveKeyScrypt('correct horse battery staple', {
    ...FAST_SCRYPT,
    salt,
    info: 'ignored',
  });
  const second = await deriveKeyScrypt('correct horse battery staple', { ...FAST_SCRYPT, salt });
  assert.equal(first.length, 32);
  assert.deepEqual(first, second);
  assert.notDeepEqual(first, await deriveKeyScrypt('different password', { ...FAST_SCRYPT, salt }));
  assert.notDeepEqual(first, await deriveKeyScrypt('correct horse battery staple', {
    ...FAST_SCRYPT,
    salt: Buffer.from('fedcba9876543210'),
  }));
  await assert.rejects(deriveKeyScrypt('password', { ...FAST_SCRYPT }), /salt is required/);
  await assert.rejects(deriveKeyScrypt('password', { salt: 'short', ...FAST_SCRYPT }), /at least 16 bytes/);
  await assert.rejects(deriveKeyScrypt('password', { salt, N: 1000 }), /power of two/);
});

test('AES-256-GCM envelopes roundtrip empty, binary, WAL, and SSTable payloads', () => {
  const secret = key();
  const payloads = [
    Buffer.alloc(0),
    Buffer.from([0, 1, 2, 3, 0, 255, 254, 253]),
    Buffer.from('WAL record: put user/1 = 你好 😀'),
    randomBytes(32 * 1024),
  ];
  for (const [index, plaintext] of payloads.entries()) {
    const context = index % 2 === 0 ? 'wal' : 'sstable';
    const envelope = encryptEnvelope(plaintext, secret, { keyId: 'storage-v1', context });
    assert.ok(Buffer.isBuffer(envelope));
    assert.notDeepEqual(envelope.subarray(-plaintext.length || undefined), plaintext);
    assert.deepEqual(decryptEnvelope(envelope, secret, { expectedContext: context }), plaintext);
    const metadata = parseEnvelopeMetadata(envelope);
    assert.equal(metadata.format, ENVELOPE_MAGIC);
    assert.equal(metadata.version, ENVELOPE_VERSION);
    assert.equal(metadata.algorithm, 'AES-256-GCM');
    assert.equal(metadata.keyId, 'storage-v1');
    assert.equal(metadata.context, context);
    assert.equal(metadata.plaintextLength, plaintext.length);
    assert.equal(metadata.nonceLength, NONCE_BYTES);
    assert.equal(metadata.tagLength, TAG_BYTES);
    assert.equal(metadata.envelopeLength, envelope.length);
    assert.ok(envelope.subarray(0, 4).equals(Buffer.from(ENVELOPE_MAGIC)));
  }
});

test('encryption uses a unique nonce and authenticates deterministic nonce metadata', () => {
  const secret = key();
  const first = encryptEnvelope('same record', secret, { keyId: 'k1', context: 'wal' });
  const second = encryptEnvelope('same record', secret, { keyId: 'k1', context: 'wal' });
  assert.notDeepEqual(first, second);

  const fixedRandom = (length) => Buffer.alloc(length, 7);
  const deterministic1 = encryptEnvelope('same record', secret, {
    keyId: 'k1', context: 'wal', randomBytes: fixedRandom,
  });
  const deterministic2 = encryptEnvelope('same record', secret, {
    keyId: 'k1', context: 'wal', randomBytes: fixedRandom,
  });
  assert.deepEqual(deterministic1, deterministic2);
  assert.throws(() => encryptEnvelope('record', secret, { randomBytes: () => Buffer.alloc(11) }), /nonce/);
});

test('wrong keys and ciphertext, tag, nonce, and metadata bitflips are rejected', () => {
  const secret = key();
  const envelope = encryptEnvelope('authenticated storage payload', secret, {
    keyId: 'key-a', context: 'sstable',
  });
  assert.throws(() => decryptEnvelope(envelope, key()), EnvelopeAuthenticationError);
  assert.throws(() => decryptEnvelope(envelope, secret, { expectedContext: 'wal' }), EnvelopeAuthenticationError);
  assert.throws(() => decryptEnvelope(envelope, secret, { keyId: 'key-b' }), EnvelopeAuthenticationError);

  const metadata = parseEnvelopeMetadata(envelope);
  const offsets = [
    metadata.nonceOffset,
    metadata.ciphertextOffset,
    metadata.tagOffset,
    metadata.ciphertextOffset + metadata.ciphertextLength - 1,
    metadata.tagOffset + TAG_BYTES - 1,
  ];
  for (const offset of offsets) {
    const tampered = Buffer.from(envelope);
    tampered[offset] ^= 0x01;
    assert.throws(() => decryptEnvelope(tampered, secret), EnvelopeAuthenticationError, `offset ${offset}`);
  }

  const contextTampered = Buffer.from(envelope);
  contextTampered[20 + Buffer.byteLength('key-a')] ^= 1;
  assert.throws(() => decryptEnvelope(contextTampered, secret), EnvelopeAuthenticationError);
});

test('malformed, truncated, extended, and unsupported envelopes are rejected', () => {
  const secret = key();
  const envelope = encryptEnvelope('payload', secret, { keyId: 'key-a' });
  for (const length of [0, 3, 19, envelope.length - 1]) {
    assert.throws(() => decryptEnvelope(envelope.subarray(0, length), secret), EnvelopeFormatError);
  }
  assert.throws(() => decryptEnvelope(Buffer.concat([envelope, Buffer.from([0])]), secret), EnvelopeFormatError);
  assert.throws(() => parseEnvelopeMetadata('not bytes'), TypeError);

  const badMagic = Buffer.from(envelope);
  badMagic[0] ^= 1;
  assert.throws(() => decryptEnvelope(badMagic, secret), EnvelopeFormatError);
  const badVersion = Buffer.from(envelope);
  badVersion[4] = ENVELOPE_VERSION + 1;
  assert.throws(() => decryptEnvelope(badVersion, secret), EnvelopeFormatError);
  const badAlgorithm = Buffer.from(envelope);
  badAlgorithm[5] = AES_256_GCM + 1;
  assert.throws(() => decryptEnvelope(badAlgorithm, secret), EnvelopeFormatError);
  assert.throws(() => encryptEnvelope('payload', key(31)), /32 bytes/);
});

test('key-ring rotation encrypts with the new key and decrypts historical envelopes', () => {
  const oldKey = key();
  const newKey = key();
  const ring = new KeyRing([{ id: 'v1', key: oldKey }]);
  const oldWAL = ring.encrypt('old WAL', { context: 'wal' });
  const oldSSTable = ring.encrypt('old SSTable', { context: 'sstable' });
  assert.equal(ring.activeKeyId, 'v1');

  ring.rotate('v2', newKey);
  assert.equal(ring.activeKeyId, 'v2');
  assert.deepEqual(ring.keyIds, ['v1', 'v2']);
  const current = ring.encrypt('current WAL', { context: 'wal' });
  assert.equal(parseEnvelopeMetadata(current).keyId, 'v2');
  assert.deepEqual(ring.decrypt(oldWAL, { expectedContext: 'wal' }), Buffer.from('old WAL'));
  assert.deepEqual(ring.decrypt(oldSSTable, { expectedContext: 'sstable' }), Buffer.from('old SSTable'));
  assert.deepEqual(ring.decrypt(current), Buffer.from('current WAL'));

  ring.activate('v1');
  assert.equal(parseEnvelopeMetadata(ring.encrypt('reactivated')).keyId, 'v1');
  assert.throws(() => ring.removeKey('v1'), /active/);
  ring.activate('v2');
  assert.equal(ring.removeKey('v1'), true);
  assert.throws(() => ring.decrypt(oldWAL), KeyNotFoundError);
  assert.throws(() => ring.rotate('v2', key()), /already exists/);
});

test('key-ring facade supports base64 keys, metadata inspection, and wrong-ring rejection', () => {
  const secret = key();
  const ring = new KeyRing({ keys: { main: secret.toString('base64') }, activeKeyId: 'main' });
  const crypto = new EnvelopeCrypto(ring);
  assert.equal(crypto.activeKeyId, 'main');
  assert.deepEqual(ring.getKeyMetadata(), { id: 'main', active: true });
  assert.deepEqual(ring.getKey('main'), secret);
  assert.notEqual(ring.getKey('main'), ring.getKey('main'));
  assert.deepEqual(ring.toJSON(), {
    activeKeyId: 'main',
    keys: [{ id: 'main', active: true }],
  });
  const envelope = crypto.encrypt('value');
  assert.deepEqual(crypto.decrypt(envelope), Buffer.from('value'));
  const wrongRing = new KeyRing([{ id: 'main', key: key() }]);
  assert.throws(() => wrongRing.decrypt(envelope), EnvelopeAuthenticationError);
});

test('password hashing stores parameters and salts and uses safe verification', async () => {
  const first = await hashPassword('p@ssword 你好', FAST_SCRYPT);
  const second = await hashPassword('p@ssword 你好', FAST_SCRYPT);
  assert.match(first, /^scrypt-v1\$N=512,r=8,p=1\$/);
  assert.notEqual(first, second);
  assert.equal(first.includes('p@ssword'), false);
  assert.equal(await verifyPassword('p@ssword 你好', first), true);
  assert.equal(await verifyPassword('wrong', first), false);
  assert.equal(await verifyPassword('p@ssword 你好', second), true);
  for (const malformed of ['', 'plain text', 'scrypt-v1$bad', null, undefined]) {
    assert.equal(await verifyPassword('p@ssword 你好', malformed), false);
  }
  await assert.rejects(hashPassword('', FAST_SCRYPT), /between 1 and 4096/);
});

test('key-prefix globs match complete keys without regular-expression injection', () => {
  assert.equal(matchesKeyPattern('tenant/acme/*', 'tenant/acme/users/1'), true);
  assert.equal(matchesKeyPattern('tenant/acme/*', 'tenant/other/users/1'), false);
  assert.equal(matchesKeyPattern('tenant/acme/*', 'prefix/tenant/acme/users/1'), false);
  assert.equal(matchesKeyPattern('user/?', 'user/a'), true);
  assert.equal(matchesKeyPattern('user/?', 'user/ab'), false);
  assert.equal(matchesKeyPattern('literal/*[x]', 'literal/*[x]'), true);
  assert.equal(matchesKeyPattern('literal/*[x]', 'literal/anything'), false);
  assert.equal(matchesKeyPattern(String.raw`literal/\*`, 'literal/*'), true);
  assert.equal(matchesKeyPattern('line*', 'line\nbreak'), true);
});

test('RBAC allows and denies every scoped permission through its role matrix', async () => {
  const access = rbac();
  access.createRole('reader', ['kv:read'], { keyPatterns: ['tenant/acme/*'] });
  access.createRole('writer', ['kv:write'], { keyPrefixes: ['tenant/acme/private/'] });
  access.createRole('analyst', ['sql:query']);
  access.createRole('ingester', ['tsdb:ingest']);
  access.createRole('operator', ['admin:compact']);
  access.createRole('superuser', '*');
  await access.createUser('alice', 'alice-password', ['reader', 'writer', 'analyst']);
  await access.createUser('bob', 'bob-password', ['ingester']);
  await access.createUser('carol', 'carol-password', ['operator']);
  await access.createUser('root', 'root-password', ['superuser']);

  const matrix = [
    ['alice', 'kv:read', 'tenant/acme/users/1', true],
    ['alice', 'kv:read', 'tenant/other/users/1', false],
    ['alice', 'kv:write', 'tenant/acme/private/key', true],
    ['alice', 'kv:write', 'tenant/acme/public/key', false],
    ['alice', 'sql:query', undefined, true],
    ['alice', 'tsdb:ingest', undefined, false],
    ['alice', 'admin:compact', undefined, false],
    ['bob', 'tsdb:ingest', undefined, true],
    ['bob', 'sql:query', undefined, false],
    ['bob', 'kv:read', 'tenant/acme/users/1', false],
    ['carol', 'admin:compact', undefined, true],
    ['carol', 'sql:query', undefined, false],
    ['root', 'kv:write', 'any/key', true],
    ['root', 'admin:compact', undefined, true],
    ['missing', 'kv:read', 'tenant/acme/users/1', false],
  ];
  for (const [username, permission, resource, expected] of matrix) {
    assert.equal(access.authorize(username, permission, resource), expected,
      `${username} ${permission} ${resource}`);
  }
  assert.equal(access.authorize('alice', 'kv:read'), false);
  assert.equal(access.assertAuthorized('alice', 'sql:query'), true);
  assert.throws(() => access.assertAuthorized('bob', 'admin:compact'), AuthorizationError);
  assert.deepEqual(PERMISSIONS, [
    'kv:read', 'kv:write', 'sql:query', 'sql:write',
    'tsdb:query', 'tsdb:ingest', 'stats:read', 'admin:compact',
  ]);
  assert.throws(() => access.createRole('invalid', ['kv:delete']), RangeError);
});

test('role assignments and direct grants intersect key scopes and update immediately', async () => {
  const access = rbac();
  access.createRole('global-reader', ['kv:read']);
  await access.createUser('scoped', 'password', [{
    role: 'global-reader', keyPrefixes: ['tenant/a/'],
  }], {
    permissions: [{ permission: 'kv:write', keyPattern: 'tenant/b/*' }],
  });
  assert.equal(access.authorize('scoped', 'kv:read', 'tenant/a/key'), true);
  assert.equal(access.authorize('scoped', 'kv:read', 'tenant/b/key'), false);
  assert.equal(access.authorize('scoped', 'kv:write', 'tenant/b/key'), true);
  assert.equal(access.authorize('scoped', 'kv:write', 'tenant/a/key'), false);

  assert.throws(() => access.assignRole('scoped', 'global-reader'), /assigned twice/);
});

test('explicitly empty key scopes deny role, assignment, and direct grants', async () => {
  const access = rbac();
  access.createRole('empty-role', ['kv:read'], { keyPatterns: [] });
  access.createRole('global-reader', ['kv:read']);
  await access.createUser('role-user', 'password', ['empty-role']);
  await access.createUser('assignment-user', 'password', [{
    role: 'global-reader', keyPrefixes: [],
  }]);
  await access.createUser('direct-user', 'password', [], {
    permissions: [{ permission: 'kv:read', keyPatterns: [] }],
  });

  assert.deepEqual(access.getRole('empty-role').permissions, []);
  for (const username of ['role-user', 'assignment-user', 'direct-user']) {
    assert.equal(access.authorize(username, 'kv:read', 'any/key'), false, username);
  }

  access.createRole('prefix-only', ['kv:read'], {
    keyPatterns: [], keyPrefixes: ['tenant/acme/'],
  });
  await access.createUser('prefix-user', 'password', ['prefix-only']);
  assert.equal(access.authorize('prefix-user', 'kv:read', 'tenant/acme/key'), true);
  assert.equal(access.authorize('prefix-user', 'kv:read', 'tenant/other/key'), false);
});

test('duplicate role assignments throw while revocation and user disabling take effect', async () => {
  const access = rbac();
  access.createRole('reader', ['kv:read']);
  await access.createUser('alice', 'password', ['reader']);
  assert.throws(() => access.assignRole('alice', 'reader'), /assigned twice/);
  assert.equal(access.revokeRole('alice', 'reader'), true);
  assert.equal(access.authorize('alice', 'kv:read', 'key'), false);
  access.assignRole('alice', 'reader', { keyPatterns: 'allowed/*' });
  assert.equal(access.authorize('alice', 'kv:read', 'allowed/key'), true);
  assert.equal(access.authorize('alice', 'kv:read', 'denied/key'), false);

  const token = await access.authenticate('alice', 'password');
  access.setUserEnabled('alice', false);
  assert.equal(access.authorize('alice', 'kv:read', 'allowed/key'), false);
  assert.throws(() => access.verifySession(token), (error) => error.code === 'TOKEN_REVOKED');
  assert.equal(await access.verifyPassword('alice', 'password'), false);
});

test('authentication returns a signed session and records success and failure audits', async () => {
  const audit = new AuditLog();
  const access = rbac({ auditLog: audit });
  access.createRole('reader', ['kv:read']);
  await access.createUser('alice', 'correct', ['reader']);
  assert.equal(await access.verifyPassword('alice', 'correct'), true);
  assert.equal(await access.verifyPassword('alice', 'wrong'), false);
  assert.equal(await access.verifyPassword('unknown', 'correct'), false);

  const token = await access.authenticate('alice', 'correct');
  const session = access.verifySession(token);
  assert.equal(session.sub, 'alice');
  assert.deepEqual(session.roles, ['reader']);
  assert.equal(session.user.passwordHash, undefined);
  assert.equal(access.authorizeToken(token, 'kv:read', 'any/key'), true);
  assert.equal(access.authorizeToken(token, 'kv:write', 'any/key'), false);
  await assert.rejects(access.authenticate('alice', 'wrong'), AuthenticationError);
  await assert.rejects(access.authenticate('unknown', 'wrong'), AuthenticationError);
  assert.equal(audit.size, 3);
  assert.deepEqual(audit.entries.map((entry) => entry.outcome), ['success', 'failure', 'failure']);
  assert.equal(audit.verify(), true);
});

test('HMAC tokens reject modification, wrong secrets, expiry, and revocation', () => {
  let now = 1_700_000_000_000;
  const manager = new SessionTokenManager({ secret: TOKEN_SECRET, ttlMs: 10_000, clock: () => now });
  const token = manager.issueToken('alice', { claims: { tenant: 'acme' }, roles: ['reader'] });
  const claims = manager.verifyToken(token);
  assert.equal(claims.sub, 'alice');
  assert.equal(claims.tenant, 'acme');
  assert.deepEqual(claims.roles, ['reader']);
  assert.ok(typeof claims.jti === 'string');
  assert.equal(claims.exp - claims.iat, 10);
  assert.equal(manager.isTokenValid(token), true);

  const parts = token.split('.');
  const modifiedPayload = Buffer.from(JSON.stringify({ ...claims, sub: 'mallory' })).toString('base64url');
  const modified = `${parts[0]}.${modifiedPayload}.${parts[2]}`;
  assert.throws(() => manager.verifyToken(modified), (error) => error.code === 'INVALID_SIGNATURE');
  assert.throws(() => new SessionTokenManager({ secret: Buffer.alloc(32, 9) }).verifyToken(token),
    (error) => error.code === 'INVALID_SIGNATURE');
  assert.throws(() => manager.verifyToken(token.replace(/.$/, parts[2].endsWith('a') ? 'b' : 'a')),
    TokenError);
  assert.throws(() => manager.verifyToken('not-a-token'), TokenError);

  assert.equal(manager.revokeToken(token), true);
  assert.equal(manager.revokeToken(token), false);
  assert.throws(() => manager.verifyToken(token), (error) => error.code === 'TOKEN_REVOKED');
  assert.equal(manager.isTokenValid(token), false);

  const expiring = manager.issueToken('bob', { ttlMs: 1000 });
  now += 1001;
  assert.throws(() => manager.verifyToken(expiring), (error) => error.code === 'TOKEN_EXPIRED');
});

test('Ed25519 tokens verify asymmetrically and reject algorithm confusion', () => {
  const pair = generateEd25519KeyPair();
  const signer = new SessionTokenManager({ algorithm: 'Ed25519', privateKey: pair.privateKey });
  const verifier = new SessionTokenManager({ algorithm: 'EdDSA', publicKey: pair.publicKey });
  const token = signer.signToken('alice');
  assert.equal(verifier.verifyToken(token).sub, 'alice');
  assert.throws(() => verifier.issueToken('alice'), (error) => error.code === 'VERIFY_ONLY');

  const other = generateEd25519KeyPair();
  const wrongVerifier = new SessionTokenManager({ algorithm: 'Ed25519', publicKey: other.publicKey });
  assert.throws(() => wrongVerifier.verifyToken(token), (error) => error.code === 'INVALID_SIGNATURE');
  assert.throws(() => new SessionTokenManager({ secret: TOKEN_SECRET }).verifyToken(token), TokenError);
});

test('all sessions for a subject can be revoked without revoking other users', () => {
  const manager = new SessionTokenManager({ secret: TOKEN_SECRET });
  const alice1 = manager.createToken('alice');
  const alice2 = manager.createToken('alice');
  const bob = manager.createToken('bob');
  assert.equal(manager.revokeAllForSubject('alice'), 2);
  for (const token of [alice1, alice2]) {
    assert.throws(() => manager.verifyToken(token), (error) => error.code === 'TOKEN_REVOKED');
  }
  assert.equal(manager.verifyToken(bob).sub, 'bob');
});

test('immutable audit entries form a SHA-256 chain and standalone tampering is detected', () => {
  let now = 1_700_000_000_000;
  const audit = new AuditLog({ clock: () => now++ });
  const first = audit.append({
    actor: 'alice', action: 'kv.write', resource: 'tenant/a/1',
    details: { bytes: 4, nested: { ok: true } },
  });
  const second = audit.append('admin.compact', { actor: 'root', details: { level: 2 } });
  assert.equal(first.sequence, 1);
  assert.equal(first.previousHash, GENESIS_HASH);
  assert.equal(second.previousHash, first.hash);
  assert.match(first.hash, /^[0-9a-f]{64}$/);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.details.nested), true);
  assert.equal(Object.isFrozen(audit.entries), true);
  assert.equal(audit.verify(), true);
  assert.equal(audit.verifyOrThrow(), true);
  assert.deepEqual([...audit], [first, second]);

  for (const mutate of [
    (entry) => { entry.action = 'kv.delete'; },
    (entry) => { entry.details.bytes = 999; },
    (entry) => { entry.sequence = 9; },
    (entry) => { entry.previousHash = '1'.repeat(64); },
    (entry) => { entry.hash = GENESIS_HASH; },
    (entry) => { entry.extra = 'unhashed'; },
  ]) {
    const entries = audit.toArray().map((entry) => ({
      ...entry,
      details: JSON.parse(JSON.stringify(entry.details)),
    }));
    mutate(entries[0]);
    assert.equal(verifyAuditChain(entries), false);
  }
  assert.equal(canonicalJSON({ z: 1, a: { y: 2, x: 3 } }), '{"a":{"x":3,"y":2},"z":1}');
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => audit.append({ action: 'bad', details: cyclic }), /cycles/);
});

test('audit ring eviction retains an anchor and verifies the remaining chain', () => {
  const audit = new AuditLog({ capacity: 3 });
  const entries = [];
  for (let index = 0; index < 8; index += 1) {
    entries.push(audit.append({ action: 'event', details: { index } }));
  }
  assert.equal(audit.size, 3);
  assert.equal(audit.sequence, 8);
  assert.equal(audit.anchorSequence, 5);
  assert.equal(audit.anchorHash, entries[4].hash);
  assert.deepEqual(audit.entries.map((entry) => entry.sequence), [6, 7, 8]);
  assert.equal(audit.entries[0].previousHash, entries[4].hash);
  assert.equal(audit.verify(), true);
  assert.equal(verifyAuditChain(audit.entries), false, 'a retained suffix needs its anchor');
  assert.equal(verifyAuditChain(audit.entries, {
    anchorHash: audit.anchorHash,
    anchorSequence: audit.anchorSequence,
  }), true);
});

test('audit file writer persists, reopens, verifies, and closes its descriptor', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'audit', 'security.ndjson');
  const writer = await AuditFileWriter.open(path, { sync: false, capacity: 2 });
  const first = await writer.append({ actor: 'alice', action: 'login' });
  await Promise.all([
    writer.append({ actor: 'bob', action: 'kv.write', details: { id: 1 } }),
    writer.append({ actor: 'bob', action: 'kv.write', details: { id: 2 } }),
  ]);
  assert.equal(writer.sequence, 3);
  assert.deepEqual(writer.entries.map((entry) => entry.sequence), [2, 3]);
  assert.equal(writer.latestHash, writer.entries.at(-1).hash);
  assert.equal(await writer.verify(), true);
  assert.equal(await verifyAuditFile(path), true);
  await writer.close();
  await writer.close();
  await assert.rejects(writer.append({ action: 'after.close' }), /closed/);

  const reopened = await AuditFileWriter.open(path, { sync: false });
  t.after(async () => reopened.close());
  assert.equal(reopened.sequence, 3);
  assert.equal(reopened.size, 3);
  const fourth = await reopened.append({ actor: 'carol', action: 'compact' });
  assert.equal(fourth.previousHash, writer.latestHash);
  assert.notEqual(fourth.hash, first.hash);
  assert.equal(await reopened.verifyOrThrow(), true);
  const lines = (await fs.readFile(path, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines.every((line) => Object.hasOwn(JSON.parse(line), 'hash')), true);
});

test('audit file bitflips, truncation, and partial records fail verification and reopen', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'audit.ndjson');
  const writer = await AuditFileWriter.open(path, { sync: false });
  await writer.append({ actor: 'alice', action: 'write', details: { value: 'original' } });
  await writer.append({ actor: 'alice', action: 'read' });
  await writer.close();
  const original = await fs.readFile(path, 'utf8');

  const changed = original.replace('original', 'tampered');
  await fs.writeFile(path, changed);
  assert.equal(await verifyAuditFile(path), false);
  await assert.rejects(AuditFileWriter.open(path), /verification failed/);

  await fs.writeFile(path, original.slice(0, -5));
  assert.equal(await verifyAuditFile(path), false);
  await assert.rejects(AuditFileWriter.open(path), /partial record|verification failed/);

  await fs.writeFile(path, '{not-json}\n');
  assert.equal(await verifyAuditFile(path), false);
  await assert.rejects(AuditFileWriter.open(path), /malformed JSON/);
});

test('password changes and deletion revoke existing sessions', async () => {
  const access = rbac();
  access.createRole('reader', ['kv:read']);
  await access.createUser('alice', 'old-password', ['reader']);
  const oldToken = await access.login('alice', 'old-password');
  await access.changePassword('alice', 'new-password');
  assert.throws(() => access.verifySession(oldToken), (error) => error.code === 'TOKEN_REVOKED');
  await assert.rejects(access.login('alice', 'old-password'), AuthenticationError);
  const newToken = await access.login('alice', 'new-password');
  assert.equal(access.verifySession(newToken).sub, 'alice');
  assert.equal(access.deleteUser('alice'), true);
  assert.throws(() => access.verifySession(newToken), (error) => error.code === 'TOKEN_REVOKED');
  assert.equal(access.getUser('alice'), undefined);
});
