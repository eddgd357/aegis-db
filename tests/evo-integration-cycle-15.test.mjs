import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GameService } from '../examples/game-backend/game-service.mjs';
import { TelemetryService } from '../examples/iot-telemetry/telemetry-service.mjs';
import { NotesService } from '../examples/semantic-notes/notes-service.mjs';
import { AegisEngine } from '../src/engine/index.mjs';
import {
  createFullBackup,
  createIncrementalBackup,
  restoreBackup,
  verifyBackup,
} from '../src/ops/backup.mjs';
import { EnvelopeCrypto } from '../src/security/envelope-crypto.mjs';
import { RESPError, RESPParser, encodeCommand } from '../src/server/resp-codec.mjs';

const QUIET_LSM = Object.freeze({
  backgroundFlush: false,
  backgroundCompaction: false,
  syncOnWrite: false,
});
const QUIET_TSDB = Object.freeze({ syncOnWrite: false });
const ENGINE_OPTIONS = Object.freeze({
  lsm: QUIET_LSM,
  tsdb: QUIET_TSDB,
  search: false,
  graph: false,
  vectors: false,
  rtree: false,
});

/** @param {import('node:test').TestContext} t @param {string} name */
async function fixture(t, name) {
  const directory = await fs.mkdtemp(join(tmpdir(), `aegis-integration-c15-${name}-`));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {string} directory */
async function assertNoTemporaryArtifacts(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    assert.equal(entry.name.includes('.checkpoint-tmp'), false, `stale checkpoint staging: ${entry.name}`);
    assert.equal(entry.name.includes('.backup-tmp'), false, `stale backup staging: ${entry.name}`);
    assert.equal(entry.name.endsWith('.tmp'), false, `stale temporary file: ${entry.name}`);
    if (entry.isDirectory()) await assertNoTemporaryArtifacts(join(directory, entry.name));
  }
}

/** @param {number} port @param {string} method @param {string} path @param {unknown} [body] */
async function request(port, method, path, body) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      connection: 'close',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) };
}

class RESPClient {
  /** @param {net.Socket} socket */
  constructor(socket) {
    this.socket = socket;
    this.parser = new RESPParser();
    this.values = [];
    this.waiters = [];
    socket.on('data', (chunk) => {
      for (const value of this.parser.push(chunk)) {
        const waiter = this.waiters.shift();
        if (waiter) waiter(value);
        else this.values.push(value);
      }
    });
    socket.on('error', () => undefined);
  }

  /** @param {number} port */
  static async connect(port) {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    return new RESPClient(socket);
  }

  next() {
    if (this.values.length > 0) return Promise.resolve(this.values.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(wrappedResolve);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('Timed out waiting for RESP reply'));
      }, 5000);
      const wrappedResolve = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      this.waiters.push(wrappedResolve);
    });
  }

  call(...args) {
    const reply = this.next();
    this.socket.write(encodeCommand(args.map((argument) => (
      typeof argument === 'number' || typeof argument === 'bigint' ? String(argument) : argument
    ))));
    return reply;
  }

  close() {
    this.socket.destroy();
  }
}

const WINDOW_QUERY = `WITH ranked AS (
  SELECT id, room, value,
    row_number() OVER (PARTITION BY room ORDER BY value DESC, id) AS position
  FROM c15_readings
)
SELECT id, room, value, position FROM ranked WHERE position = 1 ORDER BY room`;

test('HTTP CTE windows and bounded PromQL errors recover through coordinated checkpoint', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'http-query-checkpoint');
  let engine = await AegisEngine.open(join(root, 'engine'), ENGINE_OPTIONS);
  t.after(() => engine.close().catch(() => undefined));
  const http = await engine.startHTTP({ port: 0 });
  const created = await request(http.port, 'POST', '/api/v1/sql', {
    query: 'CREATE TABLE c15_readings (id INTEGER PRIMARY KEY, room TEXT, value DOUBLE)',
  });
  assert.equal(created.status, 200);
  const inserted = await request(http.port, 'POST', '/api/v1/sql', {
    query: `INSERT INTO c15_readings VALUES
      (1, 'a', 10), (2, 'a', 20), (4, 'b', 5), (5, 'b', 15)`,
  });
  assert.equal(inserted.status, 200);
  const windows = await request(http.port, 'POST', '/api/v1/sql', { query: WINDOW_QUERY });
  assert.equal(windows.status, 200);
  assert.deepEqual(windows.body.values, [[2, 'a', 20, 1], [5, 'b', 15, 1]]);

  const ingested = await request(http.port, 'POST', '/api/v1/tsdb/ingest', {
    samples: [
      { metric: 'c15_http_metric', labels: { host: 'a' }, timestamp: 1000, value: 10 },
      { metric: 'c15_http_metric', labels: { host: 'b' }, timestamp: 1000, value: 20 },
    ],
  });
  assert.equal(ingested.status, 201);
  const bounded = await request(http.port, 'POST', '/api/v1/promql/query_range', {
    query: '1', start: 0, end: 12000, step: 1,
  });
  assert.equal(bounded.status, 400);
  assert.equal(bounded.body.code, 'PROMQL_QUERY_ERROR');
  assert.match(bounded.body.error, /maximum of 11000 points/u);
  const healthy = await request(http.port, 'POST', '/api/v1/promql/query', {
    query: 'sum(c15_http_metric)', time: 1000,
  });
  assert.equal(healthy.status, 200);
  assert.equal(healthy.body.data.result[0].value[1], '30');

  const checkpoint = await engine.checkpoint(join(root, 'checkpoint'));
  const sourceOnly = await request(http.port, 'POST', '/api/v1/sql', {
    query: "INSERT INTO c15_readings VALUES (3, 'a', 99)",
  });
  assert.equal(sourceOnly.status, 200);
  await engine.close();

  engine = await AegisEngine.open(checkpoint.directory, ENGINE_OPTIONS);
  const restoredHTTP = await engine.startHTTP({ port: 0 });
  const restoredWindows = await request(restoredHTTP.port, 'POST', '/api/v1/sql', { query: WINDOW_QUERY });
  assert.equal(restoredWindows.status, 200);
  assert.deepEqual(restoredWindows.body.values, [[2, 'a', 20, 1], [5, 'b', 15, 1]]);
  const restoredPromQL = await request(restoredHTTP.port, 'POST', '/api/v1/promql/query', {
    query: 'sum(c15_http_metric)', time: 1000,
  });
  assert.equal(restoredPromQL.status, 200);
  assert.equal(restoredPromQL.body.data.result[0].value[1], '30');
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('RESP Stream errors and binary records survive independent engine checkpoint reopen', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'resp-stream-checkpoint');
  let engine = await AegisEngine.open(join(root, 'engine'), ENGINE_OPTIONS);
  let client = null;
  t.after(async () => {
    client?.close();
    await engine.close().catch(() => undefined);
  });
  let now = 100;
  let server = await engine.startRESP({ port: 0, now: () => now });
  client = await RESPClient.connect(server.port);
  const binaryField = Buffer.from([0, 255, 1]);
  const binaryValue = Buffer.from([13, 10, 0, 254]);
  assert.deepEqual(await client.call('XADD', 'c15-stream', '*', 'kind', 'first'), Buffer.from('100-0'));
  assert.deepEqual(await client.call('XADD', 'c15-stream', '*', 'deleted', 'yes'), Buffer.from('100-1'));
  assert.deepEqual(
    await client.call('XADD', 'c15-stream', '*', binaryField, binaryValue),
    Buffer.from('100-2'),
  );
  assert.equal(await client.call('XDEL', 'c15-stream', '100-1'), 1);
  const duplicate = await client.call('XADD', 'c15-stream', '100-2', 'kind', 'duplicate');
  assert.ok(duplicate instanceof RESPError);
  assert.match(duplicate.message, /equal or smaller/u);
  assert.equal(await client.call('PING'), 'PONG');

  const checkpoint = await engine.checkpoint(join(root, 'checkpoint'));
  now = 200;
  assert.deepEqual(await client.call('XADD', 'c15-stream', '*', 'source', 'only'), Buffer.from('200-0'));
  client.close();
  await engine.close();

  engine = await AegisEngine.open(checkpoint.directory, ENGINE_OPTIONS);
  now = 1;
  server = await engine.startRESP({ port: 0, now: () => now });
  client = await RESPClient.connect(server.port);
  assert.equal(await client.call('XLEN', 'c15-stream'), 2);
  const entries = await client.call('XRANGE', 'c15-stream', '-', '+');
  assert.deepEqual(entries.map(([id]) => id), [Buffer.from('100-0'), Buffer.from('100-2')]);
  assert.deepEqual(entries[1][1], [binaryField, binaryValue]);
  assert.deepEqual(
    await client.call('XADD', 'c15-stream', '*', 'after', 'restore'),
    Buffer.from('100-3'),
  );
  const stale = await client.call('XADD', 'c15-stream', '100-2', 'after', 'stale');
  assert.ok(stale instanceof RESPError);
  const incremental = await client.call('XREAD', 'STREAMS', 'c15-stream', '100-2');
  assert.deepEqual(incremental[0][1].map(([id]) => id), [Buffer.from('100-3')]);
  client.close();
  await engine.close();
  await assertNoTemporaryArtifacts(root);
});

test('rotated envelope keys decrypt mixed-generation IoT backups and reject incomplete rings cleanly', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'iot-rotated-backup');
  let now = 11000;
  const options = {
    now: () => now,
    syncOnWrite: false,
    retentionMs: Number.POSITIVE_INFINITY,
    rollups: [{ resolutionMs: 10000, retentionMs: Number.POSITIVE_INFINITY, aggregations: ['avg', 'count'] }],
    alerts: [{ name: 'hot', expression: 'temperature > 80' }],
    lsm: QUIET_LSM,
    tsdb: QUIET_TSDB,
  };
  const directory = join(root, 'iot');
  let service = await TelemetryService.open(directory, options);
  let restored = null;
  t.after(async () => {
    await restored?.close().catch(() => undefined);
    await service.close().catch(() => undefined);
  });
  await service.ingest('temperature', { sensor: 'a' }, 1000, 90);
  assert.equal(service.getAlerts()[0].since, 11000);
  const crypto = new EnvelopeCrypto({ key: Buffer.alloc(32, 0x41), keyId: 'backup-v1' });
  const full = await createFullBackup(service.engine.store, service.engine.tsdb, join(root, 'full'), { crypto });
  assert.equal(full.encryption.keyId, 'backup-v1');

  crypto.rotate('backup-v2', Buffer.alloc(32, 0x42));
  now = 21000;
  await service.ingest('temperature', { sensor: 'a' }, 11000, 70);
  const incremental = await createIncrementalBackup(
    service.engine.store,
    service.engine.tsdb,
    full.directory,
    join(root, 'incremental'),
    { crypto },
  );
  assert.equal(incremental.encryption.keyId, 'backup-v2');
  assert.equal((await verifyBackup(full.directory, { crypto })).valid, true);
  assert.equal((await verifyBackup(incremental.directory, { crypto })).valid, true);

  const incompleteRing = new EnvelopeCrypto({ key: Buffer.alloc(32, 0x42), keyId: 'backup-v2' });
  const rejectedDestination = join(root, 'rejected-restore');
  await assert.rejects(
    restoreBackup(incremental.directory, rejectedDestination, { crypto: incompleteRing }),
    /decrypted/u,
  );
  await assert.rejects(fs.stat(rejectedDestination), { code: 'ENOENT' });
  await assertNoTemporaryArtifacts(root);

  const restoredFiles = await restoreBackup(incremental.directory, join(root, 'restored'), { crypto });
  restored = await TelemetryService.open(restoredFiles.directory, options);
  const raw = await restored.query('temperature', { sensor: 'a' }, 0, 20000);
  assert.deepEqual(raw[0].samples, [
    { timestamp: 1000, value: 90 },
    { timestamp: 11000, value: 70 },
  ]);
  const rollups = await restored.query('temperature', { sensor: 'a' }, 0, 20000, { resolutionMs: 10000 });
  assert.deepEqual(Object.fromEntries(rollups.map((series) => [
    series.labels.__rollup__, series.samples.map((sample) => [sample.timestamp, sample.value]),
  ])), {
    avg: [[0, 90], [10000, 70]],
    count: [[0, 1], [10000, 1]],
  });
  assert.equal(restored.getAlerts()[0].firing, false);
  assert.deepEqual(await restored.runRollups(), []);

  now = 32000;
  await restored.ingest('temperature', { sensor: 'a' }, 31000, 80);
  assert.equal((await restored.query('temperature', {}, 0, 40000))[0].samples.length, 3);
  assert.equal((await service.query('temperature', {}, 0, 40000))[0].samples.length, 2);
  await restored.close();
  restored = null;
  await service.close();
  await assertNoTemporaryArtifacts(root);
});

test('semantic-notes incremental restore rebuilds CRUD and hybrid indexes independently', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'notes-incremental-restore');
  const directory = join(root, 'notes');
  let now = 10;
  const options = { now: () => now, syncOnWrite: false, lsm: QUIET_LSM, tsdb: QUIET_TSDB };
  let service = await NotesService.open(directory, options);
  let restored = null;
  t.after(async () => {
    await restored?.close().catch(() => undefined);
    await service.close().catch(() => undefined);
  });
  await service.createNote({
    id: 'architecture', title: 'Aegis architecture', content: 'WAL and LSM storage.', tags: ['database'],
  });
  await service.createNote({ id: 'obsolete', title: 'Obsolete note', content: 'Delete this note.' });
  const full = await createFullBackup(service.engine.store, service.engine.tsdb, join(root, 'full'));

  now = 20;
  await service.updateNote('architecture', {
    title: 'Hybrid retrieval architecture',
    content: 'BM25 and HNSW use reciprocal rank fusion.',
    tags: ['database', 'search'],
  });
  await service.createNote({
    id: 'operations', title: 'Local operations', content: 'Persistent semantic notes without external services.',
  });
  assert.equal(await service.deleteNote('obsolete'), true);
  const incremental = await createIncrementalBackup(
    service.engine.store, service.engine.tsdb, full.directory, join(root, 'incremental'),
  );
  assert.equal((await verifyBackup(incremental.directory)).valid, true);
  await service.close();

  const restoredFiles = await restoreBackup(incremental.directory, join(root, 'restored'));
  restored = await NotesService.open(restoredFiles.directory, options);
  assert.deepEqual((await restored.listNotes()).map((note) => note.id), ['architecture', 'operations']);
  const architecture = await restored.requireNote('architecture');
  assert.equal(architecture.revision, 2);
  assert.equal(architecture.updatedAt, 20);
  assert.deepEqual(architecture.tags, ['database', 'search']);
  assert.equal(await restored.getNote('obsolete'), null);
  const keyword = await restored.searchNotes('reciprocal', { mode: 'keyword' });
  assert.deepEqual(keyword.results.map((entry) => entry.id), ['architecture']);
  const hybrid = await restored.searchNotes('hybrid retrieval architecture', { mode: 'hybrid', limit: 2 });
  assert.ok(hybrid.results.some((entry) => entry.id === 'architecture'));
  assert.equal(hybrid.results.find((entry) => entry.id === 'architecture').note.content,
    'BM25 and HNSW use reciprocal rank fusion.');

  await restored.createNote({ id: 'restored-only', title: 'Independent restore', content: 'Local mutation.' });
  service = await NotesService.open(directory, options);
  assert.equal(await service.getNote('restored-only'), null);
  assert.equal(await restored.getNote('obsolete'), null);
  await restored.close();
  restored = null;
  await service.close();
  await assertNoTemporaryArtifacts(root);
});

test('game incremental restore preserves trades social mirrors telemetry and idempotent replay', { timeout: 30000 }, async (t) => {
  const root = await fixture(t, 'game-incremental-restore');
  const directory = join(root, 'game');
  let now = 1000;
  const options = { now: () => now, syncOnWrite: false, lsm: QUIET_LSM, tsdb: QUIET_TSDB };
  let service = await GameService.open(directory, options);
  let restored = null;
  t.after(async () => {
    await restored?.close().catch(() => undefined);
    await service.close().catch(() => undefined);
  });
  await service.createPlayer('alice', { gold: 100, inventory: { potion: 2 }, score: 10 });
  await service.createPlayer('bob', { gold: 20, score: 20 });
  const full = await createFullBackup(service.engine.store, service.engine.tsdb, join(root, 'full'));

  now = 2000;
  const trade = await service.trade('alice', 'bob', {
    gold: 25, items: { potion: 1 },
  }, { idempotencyKey: 'cycle-15-trade' });
  assert.equal(trade.replayed, false);
  await service.addFriend('alice', 'bob');
  await service.createGuild('recovery', { name: 'Recovery Guild' });
  await service.joinGuild('recovery', 'alice');
  await service.recordTelemetry('alice', { latencyMs: 40, online: true, timestamp: now });
  const incremental = await createIncrementalBackup(
    service.engine.store, service.engine.tsdb, full.directory, join(root, 'incremental'),
  );
  await service.close();

  const restoredFiles = await restoreBackup(incremental.directory, join(root, 'restored'));
  restored = await GameService.open(restoredFiles.directory, options);
  assert.equal((await restored.requirePlayer('alice')).gold, 75);
  assert.deepEqual((await restored.requirePlayer('alice')).inventory, { potion: 1 });
  assert.equal((await restored.requirePlayer('bob')).gold, 45);
  assert.deepEqual((await restored.requirePlayer('bob')).inventory, { potion: 1 });
  assert.deepEqual(await restored.getFriends('alice'), ['bob']);
  assert.deepEqual((await restored.requireGuild('recovery')).members, ['alice']);
  const telemetry = await restored.getTelemetry({ end: 2000, windowMs: 1000 });
  assert.equal(telemetry.onlinePlayers, 0);
  assert.equal(telemetry.averageLatencyMs, 40);
  assert.equal(telemetry.latencySamples, 1);
  const onlineMetric = restored.engine.tsdb.query([
    { label: '__name__', operator: '=', value: 'game_online_players' },
  ], 1000, 2000);
  assert.deepEqual(onlineMetric[0].samples, [{ timestamp: 2000, value: 1 }]);

  const replay = await restored.trade('alice', 'bob', {
    gold: 25, items: { potion: 1 },
  }, { idempotencyKey: 'cycle-15-trade' });
  assert.equal(replay.replayed, true);
  assert.equal(replay.sequence, trade.sequence);
  assert.equal((await restored.requirePlayer('alice')).gold, 75);
  assert.equal((await restored.requirePlayer('bob')).gold, 45);
  await restored.setScore('alice', 999);
  service = await GameService.open(directory, options);
  assert.equal((await service.requirePlayer('alice')).score, 10);
  await restored.close();
  restored = null;
  await service.close();
  await assertNoTemporaryArtifacts(root);
});
