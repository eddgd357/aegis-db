import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEK_WRAP_CONTEXT,
  EnvelopeAuthenticationError,
  EnvelopeCrypto,
  KeyNotFoundError,
  KeyRetiredError,
  KeyRing,
  decryptEnvelope,
  encryptEnvelope,
  generateKey,
  parseEnvelopeMetadata,
  rewrapDEK,
  rewrapDataKey,
  rewrapKey,
  unwrapDEK,
  unwrapDataKey,
  unwrapKey,
  verifyKeyRotation,
  wrapDEK,
  wrapDataKey,
  wrapKey,
} from '../src/security/envelope-crypto.mjs';
import {
  AuditFileWriter,
  verifyAuditFile,
  verifyAuditFileDetailed,
} from '../src/security/rbac.mjs';
import { executeCliCommand } from '../src/cli/aegis-cli.mjs';

const cliPath = fileURLToPath(new URL('../src/cli/aegis-cli.mjs', import.meta.url));

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-key-rotation-'));
  t.after(async () => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {string} path @param {number} [count] */
async function writeAudit(path, count = 3) {
  const writer = await AuditFileWriter.open(path, { sync: false });
  for (let index = 0; index < count; index += 1) {
    await writer.append({
      actor: 'rotation-test',
      action: 'key.rotate',
      details: { index, value: `original-${index}` },
    });
  }
  await writer.close();
}

/** @param {string[]} args @returns {Promise<{ code: number, stdout: string, stderr: string }>} */
function runProcess(args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
}

test('legacy single-key envelopes remain readable through an equivalent key ring', () => {
  const secret = generateKey();
  const fixedRandom = (length) => Buffer.alloc(length, 0x5a);
  const legacy = encryptEnvelope('existing payload', secret, {
    keyId: 'storage-v1',
    context: 'sstable',
    randomBytes: fixedRandom,
  });
  const snapshot = Buffer.from(legacy);
  const ring = new KeyRing([{ id: 'storage-v1', key: secret }]);

  assert.deepEqual(decryptEnvelope(legacy, secret), Buffer.from('existing payload'));
  assert.deepEqual(decryptEnvelope(legacy, ring, { expectedContext: 'sstable' }), Buffer.from('existing payload'));
  assert.deepEqual(ring.decrypt(legacy), Buffer.from('existing payload'));
  assert.deepEqual(legacy, snapshot);
  assert.equal(parseEnvelopeMetadata(legacy).keyId, 'storage-v1');
});

test('rotation activates each new version and verifies mixed historical envelopes', () => {
  const ring = new KeyRing([{ id: 'v1', key: generateKey() }]);
  const first = ring.encrypt('first', { context: 'wal' });
  ring.rotate('v2', generateKey());
  const second = ring.encrypt('second', { context: 'wal' });
  ring.rotate('v3', generateKey());
  const third = ring.encrypt('third', { context: 'wal' });

  assert.equal(ring.activeKeyId, 'v3');
  assert.deepEqual(ring.keyIds, ['v1', 'v2', 'v3']);
  assert.deepEqual([first, second, third].map((envelope) => parseEnvelopeMetadata(envelope).keyId), ['v1', 'v2', 'v3']);
  assert.deepEqual([first, second, third].map((envelope) => ring.decrypt(envelope).toString()), ['first', 'second', 'third']);
  assert.equal(ring.verify([first, second, third], { expectedContext: 'wal' }), true);
  assert.equal(verifyKeyRotation([first, second, third], ring), true);
  assert.equal(verifyKeyRotation([], ring), false);
  assert.equal(verifyKeyRotation([first], new KeyRing([{ id: 'v1', key: generateKey() }])), false);
});

test('retired and unknown versions fail cleanly without disabling the active version', () => {
  const ring = new KeyRing([{ id: 'v1', key: generateKey() }]);
  const old = ring.encrypt('historical');
  ring.rotate('v2', generateKey());
  const current = ring.encrypt('current');

  assert.throws(() => ring.retire('missing'), KeyNotFoundError);
  assert.throws(() => ring.retire('v2'), (error) => error.code === 'ACTIVE_KEY');
  assert.equal(ring.retire('v1'), ring);
  assert.equal(ring.isRetired('v1'), true);
  assert.equal(ring.isRetired('missing'), false);
  assert.throws(() => ring.decrypt(old), KeyRetiredError);
  assert.throws(() => ring.encrypt('no', { keyId: 'v1' }), KeyRetiredError);
  assert.throws(() => ring.getKey('v1'), KeyRetiredError);
  assert.throws(() => ring.activate('v1'), KeyRetiredError);
  assert.throws(() => ring.decrypt(old, { keyId: 'unknown' }), EnvelopeAuthenticationError);
  assert.equal(ring.decrypt(current).toString(), 'current');
  assert.equal(ring.verify([old, current]), false);
  assert.equal(ring.removeKey('v1'), true);
  assert.throws(() => ring.decrypt(old), KeyNotFoundError);
  assert.equal(ring.removeKey('unknown'), false);
});

test('DEK wrapping supports standalone aliases and the EnvelopeCrypto facade', () => {
  const dataKey = generateKey();
  const crypto = new EnvelopeCrypto([{ id: 'master-v1', key: generateKey() }]);

  for (const wrap of [wrapKey, wrapDEK, wrapDataKey]) {
    const wrapped = wrap(dataKey, crypto.keyRing);
    assert.equal(parseEnvelopeMetadata(wrapped).keyId, 'master-v1');
    assert.equal(parseEnvelopeMetadata(wrapped).context, DEK_WRAP_CONTEXT);
    assert.deepEqual(unwrapKey(wrapped, crypto.keyRing), dataKey);
    assert.deepEqual(unwrapDEK(wrapped, crypto.keyRing), dataKey);
    assert.deepEqual(unwrapDataKey(wrapped, crypto.keyRing), dataKey);
    assert.deepEqual(crypto.unwrapKey(wrapped), dataKey);
  }
  const wrappedByFacade = crypto.wrapKey(dataKey);
  assert.deepEqual(crypto.unwrapKey(wrappedByFacade), dataKey);
});

test('re-wrap changes only the wrapped DEK and preserves a large encrypted payload', () => {
  const dataKey = generateKey();
  const payload = randomBytes(256 * 1024);
  const payloadEnvelope = encryptEnvelope(payload, dataKey, {
    keyId: 'payload-dek',
    context: 'sstable',
  });
  const payloadSnapshot = Buffer.from(payloadEnvelope);
  const ring = new KeyRing([{ id: 'master-v1', key: generateKey() }]);
  const oldWrapped = ring.wrapKey(dataKey);

  ring.rotate('master-v2', generateKey());
  const newWrapped = ring.rewrapKey(oldWrapped);
  assert.equal(parseEnvelopeMetadata(oldWrapped).keyId, 'master-v1');
  assert.equal(parseEnvelopeMetadata(newWrapped).keyId, 'master-v2');
  assert.notDeepEqual(newWrapped, oldWrapped);
  assert.deepEqual(ring.unwrapKey(oldWrapped), dataKey);
  assert.deepEqual(ring.unwrapKey(newWrapped), dataKey);
  assert.deepEqual(payloadEnvelope, payloadSnapshot);
  assert.deepEqual(decryptEnvelope(payloadEnvelope, ring.unwrapKey(newWrapped), {
    keyId: 'payload-dek',
    expectedContext: 'sstable',
  }), payload);

  ring.retire('master-v1');
  assert.throws(() => ring.unwrapKey(oldWrapped), KeyRetiredError);
  assert.deepEqual(ring.unwrapKey(newWrapped), dataKey);
  assert.deepEqual(decryptEnvelope(payloadEnvelope, ring.unwrapKey(newWrapped)), payload);
});

test('re-wrap works across rings and raw keys with source and target selectors', () => {
  const dataKey = generateKey();
  const source = new KeyRing([{ id: 'source-v1', key: generateKey() }]);
  const destination = new KeyRing([
    { id: 'target-v1', key: generateKey() },
    { id: 'target-v2', key: generateKey() },
  ], { activeKeyId: 'target-v2' });
  const original = wrapKey(dataKey, source, { context: 'tenant-keys' });

  const migrated = rewrapKey(original, source, destination, {
    context: 'tenant-keys',
    sourceKeyId: 'source-v1',
    targetKeyId: 'target-v2',
  });
  assert.equal(parseEnvelopeMetadata(migrated).keyId, 'target-v2');
  assert.deepEqual(unwrapKey(migrated, destination, { expectedContext: 'tenant-keys' }), dataKey);

  const oldRaw = generateKey();
  const newRaw = generateKey();
  const rawWrapped = rewrapDEK(wrapDEK(dataKey, oldRaw), oldRaw, newRaw, { keyId: 'raw-v2' });
  assert.equal(parseEnvelopeMetadata(rawWrapped).keyId, 'raw-v2');
  assert.deepEqual(unwrapDEK(rawWrapped, newRaw), dataKey);
  const dataAlias = rewrapDataKey(wrapDataKey(dataKey, oldRaw), oldRaw, newRaw);
  assert.deepEqual(unwrapDataKey(dataAlias, newRaw), dataKey);
});

test('wrong keys, tampering, invalid DEKs, and retired targets are rejected', () => {
  const dataKey = generateKey();
  const correct = new KeyRing([{ id: 'shared-id', key: generateKey() }]);
  const wrong = new KeyRing([{ id: 'shared-id', key: generateKey() }]);
  const wrapped = correct.wrapKey(dataKey);

  assert.throws(() => wrong.unwrapKey(wrapped), EnvelopeAuthenticationError);
  assert.throws(() => rewrapKey(wrapped, wrong), EnvelopeAuthenticationError);
  const metadata = parseEnvelopeMetadata(wrapped);
  for (const offset of [metadata.nonceOffset, metadata.ciphertextOffset, metadata.tagOffset]) {
    const tampered = Buffer.from(wrapped);
    tampered[offset] ^= 1;
    assert.throws(() => correct.unwrapKey(tampered), EnvelopeAuthenticationError);
  }
  assert.throws(() => correct.wrapKey(Buffer.alloc(31)), /32 bytes/);
  const raw = generateKey();
  const notADek = encryptEnvelope(Buffer.alloc(31), raw, { context: DEK_WRAP_CONTEXT });
  assert.throws(() => unwrapKey(notADek, raw), /32 bytes/);

  correct.rotate('v2', generateKey());
  correct.retire('shared-id');
  assert.throws(() => correct.wrapKey(dataKey, { keyId: 'shared-id' }), KeyRetiredError);
  assert.throws(() => correct.rewrapKey(wrapped), KeyRetiredError);
});

test('detailed audit verification reports a valid chain and its head hash', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'valid.ndjson');
  await writeAudit(path, 4);
  const entries = (await fs.readFile(path, 'utf8')).trim().split('\n').map(JSON.parse);

  assert.deepEqual(await verifyAuditFileDetailed(path), {
    valid: true,
    entries: 4,
    lineNumber: null,
    reason: null,
    message: null,
    headHash: entries.at(-1).hash,
  });
  assert.equal(await verifyAuditFile(path), true);
  const result = await executeCliCommand({ format: 'json' }, `.verify-audit "${path}"`);
  assert.deepEqual(JSON.parse(result.output), {
    path,
    valid: true,
    entries: 4,
    headHash: entries.at(-1).hash,
  });
});

test('tampered, malformed, and unlinked audit records report the exact line', async (t) => {
  const directory = await temporaryDirectory(t);
  const originalPath = join(directory, 'original.ndjson');
  await writeAudit(originalPath);
  const original = await fs.readFile(originalPath, 'utf8');
  const lines = original.trim().split('\n');

  const tamperedPath = join(directory, 'tampered.ndjson');
  const tampered = [...lines];
  tampered[1] = tampered[1].replace('original-1', 'changed--1');
  await fs.writeFile(tamperedPath, `${tampered.join('\n')}\n`);
  const tamperedReport = await verifyAuditFileDetailed(tamperedPath);
  assert.equal(tamperedReport.valid, false);
  assert.equal(tamperedReport.entries, 1);
  assert.equal(tamperedReport.lineNumber, 2);
  assert.equal(tamperedReport.reason, 'hash');
  assert.match(tamperedReport.message, /line 2/);
  await assert.rejects(executeCliCommand({}, `.verify-audit "${tamperedPath}"`), /line 2/);

  const malformedPath = join(directory, 'malformed.ndjson');
  const malformed = [...lines];
  malformed[1] = '{not-json}';
  await fs.writeFile(malformedPath, `${malformed.join('\n')}\n`);
  assert.equal((await verifyAuditFileDetailed(malformedPath)).lineNumber, 2);
  assert.equal((await verifyAuditFileDetailed(malformedPath)).reason, 'malformed-json');

  const unlinkedPath = join(directory, 'unlinked.ndjson');
  const unlinked = [...lines];
  const third = JSON.parse(unlinked[2]);
  third.previousHash = '0'.repeat(64);
  unlinked[2] = JSON.stringify(third);
  await fs.writeFile(unlinkedPath, `${unlinked.join('\n')}\n`);
  assert.equal((await verifyAuditFileDetailed(unlinkedPath)).lineNumber, 3);
  assert.equal((await verifyAuditFileDetailed(unlinkedPath)).reason, 'chain');
});

test('a partial final audit record reports the truncated line and verified prefix', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'truncated.ndjson');
  await writeAudit(path);
  const original = await fs.readFile(path, 'utf8');
  await fs.writeFile(path, original.slice(0, -7));

  const report = await verifyAuditFileDetailed(path);
  assert.equal(report.valid, false);
  assert.equal(report.entries, 2);
  assert.equal(report.lineNumber, 3);
  assert.equal(report.reason, 'truncated');
  assert.match(report.message, /truncated at line 3/);
  assert.equal(await verifyAuditFile(path), false);
  await assert.rejects(executeCliCommand({}, `.verify-audit "${path}"`), /line 3/);
});

test('.verify-audit --exec returns zero for valid logs and nonzero with exact failure lines', async (t) => {
  const directory = await temporaryDirectory(t);
  const data = join(directory, 'database');
  const path = join(directory, 'audit.ndjson');
  await writeAudit(path);

  const valid = await runProcess([
    '--data', data,
    '--format', 'json',
    '--exec', `.verify-audit "${path}"`,
  ]);
  assert.equal(valid.code, 0, valid.stderr);
  assert.equal(valid.stderr, '');
  assert.equal(JSON.parse(valid.stdout).valid, true);
  assert.equal(JSON.parse(valid.stdout).entries, 3);

  const original = await fs.readFile(path, 'utf8');
  await fs.writeFile(path, original.replace('original-1', 'tampered-1'));
  const tampered = await runProcess(['--data', data, '--exec', `.verify-audit "${path}"`]);
  assert.equal(tampered.code, 1);
  assert.equal(tampered.stdout, '');
  assert.match(tampered.stderr, /Audit verification failed.*line 2/);

  await fs.writeFile(path, original.slice(0, -4));
  const truncated = await runProcess(['--data', data, '--exec', `.verify-audit "${path}"`]);
  assert.equal(truncated.code, 1);
  assert.match(truncated.stderr, /truncated at line 3/);

  await assert.rejects(executeCliCommand({}, '.verify-audit'), /Usage: \.verify-audit <path>/);
  const missing = await runProcess(['--data', data, '--exec', '.verify-audit missing.ndjson']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /ENOENT/);
});
