import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BACKUP_MANIFEST,
  BackupIntegrityError,
  BackupManager,
  createFullBackup,
  createIncrementalBackup,
  pruneBackups,
  restoreBackup,
  verifyBackup,
} from '../src/ops/backup.mjs';
import { EnvelopeCrypto } from '../src/security/envelope-crypto.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';

const LSM_OPTIONS = Object.freeze({
  backgroundFlush: false,
  backgroundCompaction: false,
  syncOnWrite: false,
});
const TSDB_OPTIONS = Object.freeze({
  blockDurationMs: 1_000_000,
  outOfOrderWindowMs: 1_000_000,
  maxHeadSamples: 10_000,
  syncOnWrite: false,
});

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-backup-ops-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {AsyncIterable<[Buffer, Buffer]>} entries */
async function collect(entries) {
  const result = [];
  for await (const [key, value] of entries) result.push([key.toString(), value.toString()]);
  return result;
}

/** @param {Array<{ labels: Record<string, string>, samples: Array<{ timestamp: number, value: number }> }>} series */
function flatten(series) {
  return series.map((entry) => ({
    labels: entry.labels,
    samples: entry.samples.map((sample) => [sample.timestamp, sample.value]),
  }));
}

/** @param {import('node:test').TestContext} t @param {string} root */
async function openSource(t, root) {
  const store = await LSMStore.open(join(root, 'source-lsm'), LSM_OPTIONS);
  const tsdb = await TSDB.open(join(root, 'source-tsdb'), TSDB_OPTIONS);
  t.after(async () => {
    await store.close().catch(() => undefined);
    await tsdb.close().catch(() => undefined);
  });
  return { store, tsdb };
}

/** @param {import('node:test').TestContext} t @param {string} directory */
async function openRestored(t, directory) {
  const store = await LSMStore.open(directory, LSM_OPTIONS);
  const tsdb = await TSDB.open(join(directory, '..', 'tsdb'), TSDB_OPTIONS);
  t.after(async () => {
    await store.close().catch(() => undefined);
    await tsdb.close().catch(() => undefined);
  });
  return { store, tsdb };
}

test('full backup restores equivalent independent LSM and TSDB state', async (t) => {
  const root = await temporaryDirectory(t);
  const { store, tsdb } = await openSource(t, root);
  await store.put('alpha', 'one');
  await store.put('flushed', 'old');
  await store.put('deleted', 'gone');
  await store.flush();
  await store.put('flushed', 'new');
  await store.delete('deleted');
  await store.put(Buffer.from([0, 255]), Buffer.from([1, 0, 254]));
  await tsdb.ingest('cpu', { host: 'a' }, 1000, 1.5);
  await tsdb.ingest('cpu', { host: 'b' }, 1100, 2.5);
  await tsdb.flush();
  await tsdb.ingest('cpu', { host: 'a' }, 1200, 3.5);

  const expectedEntries = await collect(store.scan());
  const expectedSeries = flatten(tsdb.query([], 0, 2000));
  const full = await createFullBackup({ store, tsdb, destination: join(root, 'full') });
  assert.equal(full.kind, 'full');
  assert.equal(full.sequence, store.lastSequence);
  assert.equal(full.sequenceWatermarks.tsdb.blockCount, 2);
  assert.ok(full.files.length >= 8);
  assert.ok(full.files.every((entry) => /^[0-9a-f]{64}$/u.test(entry.sha256)));
  assert.ok(full.files.every((entry) => /^[0-9a-f]{8}$/u.test(entry.crc32c)));
  assert.equal((await verifyBackup(full.directory)).valid, true);

  await store.put('after-backup', 'source-only');
  await tsdb.ingest('cpu', { host: 'a' }, 1300, 99);
  const restored = await restoreBackup(full.directory, join(root, 'restored'));
  assert.equal(restored.sequence, full.sequence);
  const recovered = await openRestored(t, restored.lsmDir);
  assert.deepEqual(await collect(recovered.store.scan()), expectedEntries);
  assert.equal(await recovered.store.get('after-backup'), null);
  assert.deepEqual(flatten(recovered.tsdb.query([], 0, 2000)), expectedSeries);
  assert.equal(recovered.tsdb.stats().headSamples, 0);
  await recovered.store.put('independent', 'yes');
  assert.equal(await store.get('independent'), null);
});

test('incremental WAL and block chains replay in order across multiple restore points', async (t) => {
  const root = await temporaryDirectory(t);
  const { store, tsdb } = await openSource(t, root);
  await store.put('key-0', 'value-0');
  await tsdb.ingest('memory', { host: 'a' }, 100, 0);
  const full = await createFullBackup(store, tsdb, join(root, 'full'));

  await store.put('key-1', 'value-1');
  await tsdb.ingest('memory', { host: 'a' }, 200, 1);
  const incremental1 = await createIncrementalBackup(store, tsdb, join(root, 'incremental-1'), {
    parent: full.directory,
  });
  assert.ok(incremental1.files.some((entry) => entry.mode === 'append'));

  await store.put('key-2', 'value-2');
  await tsdb.ingest('memory', { host: 'a' }, 300, 2);
  await store.flush();
  await tsdb.flush();
  const incremental2 = await createIncrementalBackup(store, tsdb, incremental1.directory, join(root, 'incremental-2'));
  assert.ok(incremental2.files.some((entry) => entry.path.endsWith('.sst')));
  assert.ok(incremental2.files.some((entry) => entry.path.startsWith('tsdb/block-')));
  assert.equal(incremental2.parentId, incremental1.id);
  assert.equal(incremental2.baseId, full.id);

  await store.delete('key-0');
  await store.put('key-3', 'value-3');
  await tsdb.ingest('memory', { host: 'a' }, 400, 3);
  const incremental3 = await createIncrementalBackup({
    store,
    tsdb,
    parent: incremental2.directory,
    destination: join(root, 'incremental-3'),
  });

  const firstRestore = await restoreBackup(incremental1.directory, join(root, 'restored-1'));
  const first = await openRestored(t, firstRestore.lsmDir);
  assert.deepEqual(await collect(first.store.scan()), [
    ['key-0', 'value-0'],
    ['key-1', 'value-1'],
  ]);
  assert.deepEqual(flatten(first.tsdb.query([], 0, 1000))[0].samples, [[100, 0], [200, 1]]);
  await first.store.close();
  await first.tsdb.close();

  const finalRestore = await restoreBackup(incremental3.directory, join(root, 'restored-3'));
  assert.deepEqual(finalRestore.chain, [full.id, incremental1.id, incremental2.id, incremental3.id]);
  const final = await openRestored(t, finalRestore.lsmDir);
  assert.deepEqual(await collect(final.store.scan()), [
    ['key-1', 'value-1'],
    ['key-2', 'value-2'],
    ['key-3', 'value-3'],
  ]);
  assert.deepEqual(flatten(final.tsdb.query([], 0, 1000))[0].samples, [
    [100, 0], [200, 1], [300, 2], [400, 3],
  ]);
});

test('AES-256-GCM backups roundtrip and reject missing or wrong keys', async (t) => {
  const root = await temporaryDirectory(t);
  const { store, tsdb } = await openSource(t, root);
  const crypto = new EnvelopeCrypto({ key: Buffer.alloc(32, 0x42), keyId: 'backup-key' });
  await store.put('secret', 'plaintext-value');
  await tsdb.ingest('secret_metric', {}, 1000, 42);
  const full = await createFullBackup(store, tsdb, join(root, 'encrypted-full'), { crypto });
  assert.deepEqual(full.encryption, { algorithm: 'AES-256-GCM', keyId: 'backup-key' });
  const current = await fs.readFile(join(full.directory, 'lsm', 'CURRENT'));
  assert.equal(current.includes(Buffer.from('MANIFEST')), false);
  assert.equal((await verifyBackup(full.directory, { crypto })).valid, true);
  await assert.rejects(verifyBackup(full.directory), BackupIntegrityError);
  const wrongCrypto = new EnvelopeCrypto({ key: Buffer.alloc(32, 0x24), keyId: 'backup-key' });
  await assert.rejects(verifyBackup(full.directory, { crypto: wrongCrypto }), /decrypted/u);
  await assert.rejects(
    restoreBackup(full.directory, join(root, 'wrong-key-restore'), { crypto: wrongCrypto }),
    BackupIntegrityError,
  );

  await store.put('after-full', 'also-secret');
  const incremental = await createIncrementalBackup(store, tsdb, full.directory, join(root, 'encrypted-incremental'), {
    crypto,
  });
  const restored = await restoreBackup(incremental.directory, join(root, 'encrypted-restore'), { key: Buffer.alloc(32, 0x42) });
  const recovered = await openRestored(t, restored.lsmDir);
  assert.deepEqual(await recovered.store.get('secret'), Buffer.from('plaintext-value'));
  assert.deepEqual(await recovered.store.get('after-full'), Buffer.from('also-secret'));
  assert.equal(recovered.tsdb.queryLatest([], { ts: 1000 }).at(-1).samples[0].value, 42);
});

test('verifier catches missing payloads, bitflips, manifest tampering, and truncated manifests', async (t) => {
  const root = await temporaryDirectory(t);
  const { store, tsdb } = await openSource(t, root);
  await store.put('integrity', 'checksummed');
  const full = await createFullBackup(store, tsdb, join(root, 'source-backup'));
  const manifest = JSON.parse(await fs.readFile(join(full.directory, BACKUP_MANIFEST), 'utf8'));
  const payload = manifest.files.find((entry) => entry.bytes > 0);
  assert.ok(payload);

  const missing = join(root, 'missing');
  await fs.cp(full.directory, missing, { recursive: true });
  await fs.rm(join(missing, ...payload.archive.split('/')));
  await assert.rejects(verifyBackup(missing), /missing/u);

  const bitflip = join(root, 'bitflip');
  await fs.cp(full.directory, bitflip, { recursive: true });
  const bitflipPath = join(bitflip, ...payload.archive.split('/'));
  const bytes = await fs.readFile(bitflipPath);
  bytes[Math.floor(bytes.length / 2)] ^= 0x01;
  await fs.writeFile(bitflipPath, bytes);
  const report = await verifyBackup(bitflip, { throwOnError: false });
  assert.equal(report.valid, false);
  assert.match(report.error.message, /checksum/u);

  const truncatedPayload = join(root, 'truncated-payload');
  await fs.cp(full.directory, truncatedPayload, { recursive: true });
  const truncatedPayloadPath = join(truncatedPayload, ...payload.archive.split('/'));
  const original = await fs.readFile(truncatedPayloadPath);
  await fs.writeFile(truncatedPayloadPath, original.subarray(0, -1));
  await assert.rejects(verifyBackup(truncatedPayload), /wrong size/u);

  const tampered = join(root, 'tampered');
  await fs.cp(full.directory, tampered, { recursive: true });
  manifest.createdAt = new Date(Date.parse(manifest.createdAt) + 1000).toISOString();
  await fs.writeFile(join(tampered, BACKUP_MANIFEST), JSON.stringify(manifest));
  await assert.rejects(verifyBackup(tampered), /manifest checksum/u);

  const truncatedManifest = join(root, 'truncated-manifest');
  await fs.cp(full.directory, truncatedManifest, { recursive: true });
  const manifestPath = join(truncatedManifest, BACKUP_MANIFEST);
  const originalManifest = await fs.readFile(manifestPath);
  await fs.writeFile(manifestPath, originalManifest.subarray(0, Math.floor(originalManifest.length / 2)));
  await assert.rejects(verifyBackup(truncatedManifest), /complete backup manifest/u);
});

test('retention keeps the last N full backups and all dependent incrementals', async (t) => {
  const root = await temporaryDirectory(t);
  const { store, tsdb } = await openSource(t, root);
  const backups = join(root, 'backups');
  await fs.mkdir(backups);
  const chains = [];
  for (let index = 0; index < 3; index += 1) {
    await store.put(`generation-${index}`, String(index));
    const full = await createFullBackup(store, tsdb, join(backups, `full-${index}`));
    await store.put(`incremental-${index}`, String(index));
    const incremental = await createIncrementalBackup(
      store, tsdb, full.directory, join(backups, `incremental-${index}`),
    );
    chains.push({ full, incremental });
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  const removed = await pruneBackups(backups, 2);
  assert.deepEqual(new Set(removed), new Set([chains[0].full.directory, chains[0].incremental.directory]));
  assert.deepEqual(new Set(removed.removed), new Set(removed));
  assert.equal(removed.kept.length, 4);
  for (const chain of chains.slice(1)) {
    assert.equal((await verifyBackup(chain.full.directory)).valid, true);
    assert.equal((await verifyBackup(chain.incremental.directory)).valid, true);
    const restored = await restoreBackup(chain.incremental.directory, join(root, `restored-${chain.full.id}`));
    const recovered = await LSMStore.open(restored.lsmDir, LSM_OPTIONS);
    assert.deepEqual(await recovered.get(`generation-${chains.indexOf(chain)}`), Buffer.from(String(chains.indexOf(chain))));
    await recovered.close();
  }
  await assert.rejects(fs.stat(chains[0].full.directory), { code: 'ENOENT' });
  await assert.rejects(fs.stat(chains[0].incremental.directory), { code: 'ENOENT' });
});

test('BackupManager coordinates default chain state and retention', async (t) => {
  const root = await temporaryDirectory(t);
  const { store, tsdb } = await openSource(t, root);
  const manager = new BackupManager({ store, tsdb, directory: join(root, 'managed') });
  await store.put('managed', 'full');
  const full = await manager.full(join(root, 'managed', 'full'));
  assert.equal(manager.lastBackup, full.directory);
  await store.put('managed', 'incremental');
  const incremental = await manager.incremental(join(root, 'managed', 'incremental'));
  assert.equal((await manager.verify()).valid, true);
  const restored = await manager.restore(join(root, 'managed-restore'));
  const recovered = await LSMStore.open(restored.lsmDir, LSM_OPTIONS);
  t.after(() => recovered.close());
  assert.deepEqual(await recovered.get('managed'), Buffer.from('incremental'));
  assert.equal(incremental.parentId, full.id);
  assert.deepEqual(await manager.prune(1), []);
});
