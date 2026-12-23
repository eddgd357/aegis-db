import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { deflateSync } from 'node:zlib';

import { CompactionEngine } from '../src/storage/compaction.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { ManifestLog, VersionEdit } from '../src/storage/manifest.mjs';
import { LockManager, WaitForGraph } from '../src/storage/mvcc.mjs';
import {
  FOOTER_SIZE,
  SSTableBuilder,
  SSTableReader,
} from '../src/storage/sstable.mjs';
import { VersionSet } from '../src/storage/versionset.mjs';
import {
  WALWriter,
  WALReader,
  decodeRecord,
  encodeBatch,
} from '../src/storage/wal.mjs';
import { crc32c, maskCrc } from '../src/storage/crc32.mjs';
import { PersistentBlock } from '../src/tsdb/block.mjs';
import {
  FloatCodec,
  Simple8b,
  TimestampCodec,
} from '../src/tsdb/compression.mjs';
import { InvertedIndex } from '../src/tsdb/index.mjs';
import { TSDB, TSDBWAL } from '../src/tsdb/tsdb.mjs';
import {
  ColumnBatch,
  QueryExecutor,
  evaluateExpression,
} from '../src/query/executor.mjs';
import { parseExpression } from '../src/query/sql-parser.mjs';
import { MVCCStateMachine } from '../src/raft/multi-raft.mjs';
import { RaftNode } from '../src/raft/raft.mjs';
import { globMatch } from '../src/server/resp-server.mjs';
import { HTTPServer } from '../src/server/http-server.mjs';

async function temporaryDirectory(t, prefix = 'aegis-audit-') {
  const directory = await fs.mkdtemp(join(tmpdir(), prefix));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function literal(value) {
  return { type: 'NumberLiteral', value, raw: String(value) };
}

test('WAL decoded fields do not alias the encoded input', () => {
  const encoded = encodeBatch(4, [{ type: 'put', key: Buffer.from('key'), value: Buffer.from('value') }]);
  const decoded = decodeRecord(encoded);
  encoded.fill(0);
  assert.deepEqual(decoded.ops[0].key, Buffer.from('key'));
  assert.deepEqual(decoded.ops[0].value, Buffer.from('value'));
});

test('WAL recovery enforces independent file and logical-record size limits', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'limited.wal');
  const writer = new WALWriter(path);
  await writer.open();
  await writer.append(Buffer.alloc(16));
  await writer.close();

  const result = await new WALReader(path, { maxRecordSize: 8 }).readAll();
  assert.equal(result.diagnostics.reason, 'record-size-exceeded');
  assert.equal(result.length, 0);
  await assert.rejects(new WALReader(path, { maxFileSize: 4 }).readAll(), /exceeds 4 bytes/);
  assert.throws(() => new WALReader(path, { maxFileSize: 4 }).readAllSync(), /exceeds 4 bytes/);
});

test('batch WAL recovery preserves one atomic commit sequence', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, '000001.wal');
  const writer = new WALWriter(path);
  await writer.open();
  await writer.append(encodeBatch(7, [
    { type: 'put', key: Buffer.from('a'), value: Buffer.from('first') },
    { type: 'put', key: Buffer.from('b'), value: Buffer.from('second') },
  ]));
  await writer.close();

  const store = await LSMStore.open(directory, {
    backgroundFlush: false,
    backgroundCompaction: false,
    closeFlush: false,
  });
  t.after(() => store.close());
  assert.equal((await store.getEntry('a')).seq, 7);
  assert.equal((await store.getEntry('b')).seq, 7);
  assert.equal(store.lastSequence, 7);
  assert.deepEqual(await store.get('b'), Buffer.from('second'));
});

test('reader and Version file metadata cannot be mutated through returned buffers', async (t) => {
  const directory = await temporaryDirectory(t);
  const tablePath = join(directory, '000001.sst');
  const builder = new SSTableBuilder(tablePath);
  builder.add('a', 'one');
  await builder.finish();
  const reader = await SSTableReader.open(tablePath);
  const metadata = reader.metadata;
  metadata.minKey[0] = 0xff;
  assert.equal(reader.metadata.minKey.toString(), 'a');
  const minimum = reader.minKey;
  minimum[0] = 0xff;
  assert.equal(reader.minKey.toString(), 'a');
  await reader.close();

  const versions = await VersionSet.open(directory);
  t.after(() => versions.close());
  await versions.logAndApply(new VersionEdit({
    addFiles: [{
      level: 0,
      fileNumber: 1,
      fileSize: 1,
      minKey: Buffer.from('a'),
      maxKey: Buffer.from('a'),
      minSeq: 0,
      maxSeq: 0,
      entryCount: 1,
      tombstoneCount: 0,
    }],
  }));
  const file = versions.current.getFiles(0)[0];
  file.minKey[0] = 0xff;
  assert.equal(versions.current.getFiles(0)[0].minKey.toString(), 'a');
});

test('SSTable decompression rejects blocks beyond the output limit', async (t) => {
  const directory = await temporaryDirectory(t);
  const sourcePath = join(directory, 'source.sst');
  const builder = new SSTableBuilder(sourcePath);
  builder.add('key', 'value');
  await builder.finish();
  const original = await fs.readFile(sourcePath);
  const compressed = deflateSync(Buffer.alloc(64 * 1024 * 1024 + 1));
  const stored = Buffer.alloc(compressed.length + 5);
  compressed.copy(stored, 0);
  stored[compressed.length] = 1;
  stored.writeUInt32LE(maskCrc(crc32c(compressed, crc32c(Uint8Array.of(1)))), compressed.length + 1);
  const prefix = original.subarray(0, original.length - FOOTER_SIZE);
  const footer = Buffer.from(original.subarray(original.length - FOOTER_SIZE));
  footer.writeBigUInt64LE(BigInt(prefix.length), 24);
  footer.writeUInt32LE(stored.length, 32);
  footer.writeUInt32LE(maskCrc(crc32c(footer.subarray(0, FOOTER_SIZE - 4))), FOOTER_SIZE - 4);
  const maliciousPath = join(directory, 'malicious.sst');
  await fs.writeFile(maliciousPath, Buffer.concat([prefix, stored, footer]));
  await assert.rejects(SSTableReader.open(maliciousPath), /Cannot decompress meta block/);
});

test('failed manifest pointer swap removes the unreferenced new manifest', async (t) => {
  const directory = await temporaryDirectory(t);
  const manifest = new ManifestLog(directory);
  await manifest.open();
  const originalRename = fs.rename;
  const renameMock = t.mock.method(fs, 'rename', async (from, to) => {
    if (basename(to) === 'CURRENT') {
      const error = new Error('injected CURRENT rename failure');
      error.code = 'EACCES';
      throw error;
    }
    return originalRename(from, to);
  });
  t.after(() => renameMock.mock.restore());
  await assert.rejects(manifest.writeSnapshot(new VersionEdit({ lastSequence: 1 })), /injected/);
  const names = (await fs.readdir(directory)).filter((name) => name.startsWith('MANIFEST-'));
  assert.deepEqual(names, ['MANIFEST-000001']);
  await manifest.close();
});

test('checkpoint metadata is synced before its atomic rename', async (t) => {
  const directory = await temporaryDirectory(t);
  const destination = join(directory, 'checkpoint');
  const store = await LSMStore.open(join(directory, 'store'), {
    backgroundFlush: false,
    backgroundCompaction: false,
  });
  t.after(() => store.close());
  await store.put('key', 'value');
  const originalOpen = fs.open;
  let synced = false;
  const openMock = t.mock.method(fs, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    if (String(args[0]).includes('.CHECKPOINT.')) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        synced = true;
        return sync();
      };
    }
    return handle;
  });
  t.after(() => openMock.mock.restore());
  await store.checkpoint(destination);
  assert.equal(synced, true);
  assert.ok(JSON.parse(await fs.readFile(join(destination, 'CHECKPOINT'), 'utf8')).files.includes('CURRENT'));
});

test('compaction retains its base Version until the queued run starts', async () => {
  const versions = new VersionSet('/unused');
  const engine = new CompactionEngine({ versionSet: versions });
  let observedRefs = 0;
  engine.pickCompaction = (version) => ({
    version,
    level: 0,
    outputLevel: 1,
    inputFiles: [],
    outputFiles: [],
  });
  engine.runCompaction = async (job) => {
    observedRefs = job.version.refCount;
    job.version.unref();
    return { job };
  };
  await engine.compact();
  assert.ok(observedRefs >= 2);
  assert.equal(versions.current.refCount, 1);
  await versions.close();
});

test('lock acquisition cleans queued state when graph validation fails', async () => {
  const graph = new WaitForGraph({
    chooseVictim() { throw new RangeError('injected graph failure'); },
  });
  const locks = new LockManager({ waitForGraph: graph, timeout: 1000 });
  await locks.acquire('a', 1);
  await locks.acquire('b', 2);
  const waiting = locks.acquire('b', 1);
  waiting.catch(() => undefined);
  await assert.rejects(locks.acquire('a', 2), /injected graph failure/);
  assert.equal(locks.waitingCount('a'), 0);
  locks.releaseAll(1);
  locks.releaseAll(2);
  await assert.rejects(waiting, /wait for a lock/);
});

test('compressed stream counts are checked before allocating output arrays', () => {
  assert.throws(() => TimestampCodec.decode(Uint8Array.of(0, 0xff, 0xff, 0xff, 0xff)), /truncated/);
  assert.throws(() => FloatCodec.decode(Uint8Array.of(0xff, 0xff, 0xff, 0xff)), /truncated/);
  assert.throws(() => Simple8b.decode(Uint8Array.of(0, 0x7f)), /truncated|available/);
});

test('regex matchers reject catastrophic constructs and backreferences', () => {
  const index = new InvertedIndex();
  index.getOrCreateSeries({ value: 'aaaa' });
  for (const pattern of ['(a+)+$', '(a|aa)+$', '(a)\\1']) {
    assert.throws(
      () => index.findSeries([{ label: 'value', operator: '=~', value: pattern }]),
      /unsafe|backreferences/,
    );
  }
  assert.deepEqual(index.findSeries([{ label: 'value', operator: '=~', value: 'a+' }]), [0]);
});

test('persistent block label serialization resists prototype pollution', async (t) => {
  const directory = await temporaryDirectory(t);
  const labels = [['__proto__', 'polluted'], ['constructor', 'safe']];
  const block = await PersistentBlock.create(directory, [{ labels, samples: [{ timestamp: 1, value: 2 }] }], { id: 'proto' });
  assert.equal(Object.prototype.polluted, undefined);
  const loaded = await PersistentBlock.open(block.directory);
  assert.equal(loaded.allSeries()[0].labels.__proto__, 'polluted');
  assert.equal(loaded.allSeries()[0].labels.constructor, 'safe');
});

test('multi-Raft state exposes special user keys as own properties', () => {
  const state = new MVCCStateMachine();
  state.apply({ type: 'put', key: '__proto__', arg: { value: 'safe', startTs: 1, commitTs: 1 } });
  state.apply({ type: 'put', key: 'constructor', arg: { value: 2, startTs: 2, commitTs: 2 } });
  const values = state.getState();
  assert.equal(Object.hasOwn(values, '__proto__'), true);
  assert.equal(values.__proto__, 'safe');
  assert.equal(values.constructor, 2);
});

test('TSDB WAL close closes the handle even when sync fails', async () => {
  const wal = new TSDBWAL('/unused');
  let closed = 0;
  wal._handle = {
    async sync() { throw new Error('injected sync failure'); },
    async close() { closed += 1; },
  };
  await assert.rejects(wal.close(), /injected sync failure/);
  assert.equal(closed, 1);
  assert.equal(wal._handle, null);
  await wal.close();
});

test('TSDB WAL reset failure leaves a closable empty handle state', async (t) => {
  const directory = await temporaryDirectory(t);
  const wal = new TSDBWAL(join(directory, 'head.wal'));
  await wal.open();
  const openMock = t.mock.method(fs, 'open', async () => {
    throw new Error('injected reset open failure');
  });
  t.after(() => openMock.mock.restore());
  await assert.rejects(wal.reset(), /injected reset open failure/);
  assert.equal(wal._handle, null);
  await wal.close();
});

test('TSDB open closes its WAL when replay validation fails', async (t) => {
  const directory = await temporaryDirectory(t);
  const writer = new TSDBWAL(join(directory, 'head.wal'), { syncOnWrite: false });
  await writer.open();
  await writer.append({ type: 'append', labels: {}, timestamp: 0, value: 'invalid' });
  await writer.close();
  const originalClose = TSDBWAL.prototype.close;
  let calls = 0;
  const closeMock = t.mock.method(TSDBWAL.prototype, 'close', async function close() {
    calls += 1;
    return originalClose.call(this);
  });
  t.after(() => closeMock.mock.restore());
  await assert.rejects(TSDB.open(directory), /sample value/);
  assert.equal(calls, 1);
});

test('ColumnBatch supports prototype-named columns without changing object prototypes', () => {
  const batch = new ColumnBatch(Object.fromEntries([['__proto__', [1, 2]]]));
  assert.deepEqual(Array.from(batch.getColumn('__proto__')), [1, 2]);
  assert.equal(batch.getValue(1, '__proto__'), 2);
  const rows = batch.toRows();
  assert.equal(Object.hasOwn(rows[0], '__proto__'), true);
  assert.equal(rows[0].__proto__, 1);
  assert.equal(rows[1].__proto__, 2);
  assert.equal(Object.prototype[1], undefined);
});

test('SQL bigint comparisons remain exact beyond the double safe range', async () => {
  const small = literal(9_007_199_254_740_992n);
  const large = literal(9_007_199_254_740_993n);
  const expression = (operator, left, right) => ({ type: 'BinaryExpression', operator, left, right });
  assert.equal(await evaluateExpression(expression('=', small, large)), false);
  assert.equal(await evaluateExpression(expression('>', small, large)), false);
  assert.equal(await evaluateExpression(expression('<', small, large)), true);
  assert.equal(await evaluateExpression(expression('>', large, small)), true);
});

test('SQL LIKE uses linear wildcard matching and preserves escapes and Unicode', async () => {
  assert.equal(await evaluateExpression(parseExpression("'a😀c' LIKE 'a_c'")), true);
  assert.equal(await evaluateExpression(parseExpression("'a%c' LIKE 'a!%c' ESCAPE '!'")), true);
  const subject = 'a'.repeat(40);
  const pattern = '%a%'.repeat(12) + 'b';
  assert.equal(await evaluateExpression(parseExpression(`'${subject}' LIKE '${pattern}'`)), false);
});

test('SQL NULL three-valued logic covers AND, OR, NOT, IN, and BETWEEN', async () => {
  const expected = new Map([
    ['NULL AND FALSE', false],
    ['NULL AND TRUE', null],
    ['NULL OR TRUE', true],
    ['NULL OR FALSE', null],
    ['NOT NULL', null],
    ['1 IN (2, NULL)', null],
    ['1 NOT IN (1, NULL)', false],
    ['NULL BETWEEN 1 AND 2', null],
    ['1 NOT BETWEEN NULL AND 2', null],
  ]);
  for (const [sql, result] of expected) {
    assert.equal(await evaluateExpression(parseExpression(sql)), result, sql);
  }
});

test('multi-row INSERT and UPDATE reject pending primary and unique-key collisions', async (t) => {
  const directory = await temporaryDirectory(t);
  const store = await LSMStore.open(directory, { backgroundFlush: false, backgroundCompaction: false });
  t.after(() => store.close());
  const executor = new QueryExecutor(store);
  await executor.execute('CREATE TABLE users (id INT PRIMARY KEY, email TEXT)');
  await executor.createIndex('users', 'email', { unique: true });
  await assert.rejects(
    executor.execute("INSERT INTO users VALUES (1, 'same'), (2, 'same')"),
    /Unique index constraint/,
  );
  assert.equal((await executor.execute('SELECT * FROM users')).rowCount, 0);
  await executor.execute("INSERT INTO users VALUES (1, 'a'), (2, 'b')");
  await assert.rejects(executor.execute('UPDATE users SET id = 3'), /Duplicate primary key/);
  await assert.rejects(executor.execute("UPDATE users SET email = 'same'"), /Unique index constraint/);
  assert.deepEqual((await executor.execute('SELECT id FROM users ORDER BY id')).values, [[1], [2]]);
});

test('RESP glob matching is linear and supports escapes, classes, and Unicode', () => {
  const match = (pattern, value) => globMatch(Buffer.from(pattern), Buffer.from(value));
  assert.equal(match('a[0-9]?', 'a5😀'), true);
  assert.equal(match('a[^0-9]', 'ax'), true);
  assert.equal(match('a\\*b', 'a*b'), true);
  assert.equal(match('*a*a*a*a*b', 'a'.repeat(60)), false);
  assert.equal(match('[', '['), true);
});

test('Raft rejects non-contiguous AppendEntries instead of corrupting its log', () => {
  const node = new RaftNode({ id: 'n1', peers: [] });
  assert.throws(() => node.handleAppendEntries({
    term: 1,
    leaderId: 'n2',
    prevLogIndex: 0,
    prevLogTerm: 0,
    entries: [
      { term: 1, index: 1, type: 'COMMAND', command: 'a' },
      { term: 1, index: 3, type: 'COMMAND', command: 'b' },
    ],
    leaderCommit: 0,
  }), /contiguous from index 2/);
  assert.equal(node.log.length, 0);
  assert.throws(() => new RaftNode({ id: Number.NaN }), /finite/);
});

test('HTTP server close tears down SSE timers and all close listeners', async () => {
  const server = new HTTPServer(null);
  const request = new EventEmitter();
  request.socket = new EventEmitter();
  const response = new EventEmitter();
  response.destroyed = false;
  response.writable = true;
  response.writableEnded = false;
  response.writeHead = () => response;
  response.write = () => true;
  response.end = () => { response.writableEnded = true; };
  server._serveEvents(request, response);
  assert.equal(server.sseClients.size, 1);
  assert.equal(request.listenerCount('aborted'), 1);
  assert.equal(request.socket.listenerCount('close'), 1);
  await server.close();
  assert.equal(server.sseClients.size, 0);
  assert.equal(request.listenerCount('aborted'), 0);
  assert.equal(request.socket.listenerCount('close'), 0);
  assert.equal(response.listenerCount('close'), 0);
  assert.equal(response.writableEnded, true);
});
