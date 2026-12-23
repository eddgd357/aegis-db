import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  CliError,
  executeCliCommand,
  formatCliResult,
  formatCsv,
  formatTable,
  isSqlComplete,
  parseCliArguments,
  runRepl,
  tokenizeCliCommand,
} from '../src/cli/aegis-cli.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { WALWriter, encodePut } from '../src/storage/wal.mjs';
import { TSDB } from '../src/tsdb/tsdb.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const cliPath = join(projectRoot, 'src', 'cli', 'aegis-cli.mjs');
let directory;
let store;
let tsdb;

before(async () => {
  directory = await fs.mkdtemp(join(tmpdir(), 'aegis-cli-test-'));
  store = await LSMStore.open(join(directory, 'store'), {
    backgroundFlush: false,
    backgroundCompaction: false,
  });
  tsdb = await TSDB.open(join(directory, 'tsdb'), { syncOnWrite: false, lookbackMs: 100_000 });
});

after(async () => {
  await tsdb?.close();
  await store?.close();
  await fs.rm(directory, { recursive: true, force: true });
});

/** @param {'json'|'table'|'csv'} [format] @param {Record<string, unknown>} [extra] */
function context(format = 'table', extra = {}) {
  return { store, tsdb, format, ...extra };
}

/** @param {string[]} args @returns {Promise<{ code: number, stdout: string, stderr: string }>} */
function runProcess(args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: projectRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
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

test('.help, .quit, and .exit work without storage and report argument errors', async () => {
  const help = await executeCliCommand({}, '.help');
  assert.equal(help.data.commands.length, 15);
  assert.match(help.output, /\.inspect-sst/);
  assert.match(help.output, /\.promql/);
  assert.equal((await executeCliCommand({}, '.quit')).quit, true);
  assert.equal((await executeCliCommand({}, '.exit')).output, 'Bye.');
  assert.equal((await executeCliCommand({}, '  ')).empty, true);
  await assert.rejects(executeCliCommand({}, '.unknown'), /Unknown command/);
  await assert.rejects(executeCliCommand({}, '.help extra'), /Usage: \.help/);
  await assert.rejects(executeCliCommand({}, '.quit now'), /Usage: \.quit/);
});

test('tokenizer handles quoted values, empty arguments, escapes, and malformed quotes', () => {
  assert.deepEqual(tokenizeCliCommand('one "two words" \'three four\' "" a\\ b'), [
    'one', 'two words', 'three four', '', 'a b',
  ]);
  assert.deepEqual(tokenizeCliCommand('"a\\"b"'), ['a"b']);
  assert.deepEqual(tokenizeCliCommand(String.raw`"C:\Users\example\data"`), [String.raw`C:\Users\example\data`]);
  assert.throws(() => tokenizeCliCommand('"unfinished'), CliError);
});

test('.put, .get, .scan, and .del provide structured key/value results', async () => {
  const ctx = context();
  const put = await executeCliCommand(ctx, '.put cli:alpha "hello world"');
  assert.equal(put.data.value, 'hello world');
  assert.equal((await executeCliCommand(ctx, '.get cli:alpha')).data.value, 'hello world');
  await executeCliCommand(ctx, '.put cli:beta second');
  await executeCliCommand(ctx, '.put other:gamma third');
  const scan = await executeCliCommand(ctx, '.scan cli: 1');
  assert.deepEqual(scan.data.entries, [{ key: 'cli:alpha', value: 'hello world' }]);
  assert.equal(scan.data.limit, 1);
  assert.match(scan.output, /cli:alpha/);
  assert.deepEqual((await executeCliCommand(ctx, '.scan cli: 0')).data.entries, []);
  assert.deepEqual((await executeCliCommand(ctx, '.get missing')).data, { key: 'missing', value: null });
  assert.match((await executeCliCommand(ctx, '.get missing')).output, /NULL/);
  const deleted = await executeCliCommand(ctx, '.del cli:alpha');
  assert.equal(deleted.data.deleted, true);
  assert.equal((await executeCliCommand(ctx, '.get cli:alpha')).data.value, null);
  assert.equal((await executeCliCommand(ctx, '.del cli:alpha')).data.deleted, false);
});

test('SQL DDL/DML/SELECT, .tables, and .stats use the real query and storage engines', async () => {
  const ctx = context();
  const created = await executeCliCommand(ctx, 'CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL);');
  assert.equal(created.data.command, 'CREATE TABLE');
  assert.match(created.output, /0 affected rows/);
  const inserted = await executeCliCommand(ctx, "INSERT INTO people VALUES (1, 'Ada'), (2, 'Bob');");
  assert.equal(inserted.data.affectedRows, 2);
  const selected = await executeCliCommand(ctx, 'SELECT id, name FROM people ORDER BY id DESC;');
  assert.deepEqual(selected.data.values, [[2, 'Bob'], [1, 'Ada']]);
  assert.match(selected.output, /\+----/);
  assert.match(selected.output, /Bob/);
  const tables = await executeCliCommand(ctx, '.tables');
  const people = tables.data.tables.find((table) => table.name === 'people');
  assert.equal(people.columns.length, 2);
  assert.match(tables.output, /id INTEGER, name TEXT/);
  const stats = await executeCliCommand(ctx, '.stats');
  assert.equal(stats.data.store.directory, store.dir);
  assert.equal(stats.data.tsdb.seriesCount, 0);
  assert.match(stats.output, /store\.memory\.activeEntries/);
});

test('JSON, CSV, and table formatting preserve values and automate cleanly', async () => {
  const sql = "SELECT 'a,b' AS text, 'say ''hi''' AS quote, NULL AS missing;";
  const json = await executeCliCommand(context('json'), sql);
  assert.deepEqual(JSON.parse(json.output).rows, [{ text: 'a,b', quote: "say 'hi'", missing: null }]);
  const csv = await executeCliCommand(context('csv'), sql);
  assert.equal(csv.output, 'text,quote,missing\n"a,b",say \'hi\',');
  const table = await executeCliCommand(context('table'), sql);
  assert.match(table.output, /^\+-+/u);
  assert.match(table.output, /NULL/);
  const timed = await executeCliCommand(context('table', { timing: true }), 'SELECT 1 AS n;');
  assert.match(timed.output, /\(\d+\.\d{2} ms\)$/);
  assert.equal(formatCsv(['a'], [['x"y', 'ignored']]), 'a\n"x""y"');
  assert.equal(formatTable(['a'], [[null]]), '+------+\n| a    |\n+------+\n| NULL |\n+------+');
  assert.equal(formatCliResult({ data: { big: 2n }, columns: [], values: [] }, 'json'), '{\n  "big": "2"\n}');
  assert.throws(() => formatCliResult({ data: null }, 'xml'), /Unknown format/);
});

test('.explain renders separate logical and physical plan trees', async () => {
  const result = await executeCliCommand(context(), '.explain SELECT name FROM people WHERE id = 1;');
  assert.match(result.data.logicalPlan, /^Project/);
  assert.match(result.data.logicalPlan, /physical=logical/);
  assert.match(result.data.physicalPlan, /physical=/);
  assert.match(result.output, /Logical plan:\n/);
  assert.match(result.output, /Physical plan:\n/);
  assert.match(result.output, /Filter/);
  const ddl = await executeCliCommand(context(), '.explain CREATE TABLE planned (id INT PRIMARY KEY)');
  assert.equal(ddl.data.logicalPlan, null);
  assert.match(ddl.data.physicalPlan, /CreateTable/);
});

test('.promql executes scalar instant queries and labeled range queries', async () => {
  await tsdb.ingestBatch([
    { metric: 'requests', labels: { job: 'api' }, timestamp: 0, value: 1 },
    { metric: 'requests', labels: { job: 'api' }, timestamp: 1000, value: 3 },
    { metric: 'requests', labels: { job: 'worker' }, timestamp: 1000, value: 5 },
  ]);
  const scalar = await executeCliCommand(context(), ".promql '1 + 2'");
  assert.equal(scalar.data.resultType, 'scalar');
  assert.deepEqual(scalar.data.result[1], '3');
  const range = await executeCliCommand(context(), '.promql requests 0 1000 1s');
  assert.equal(range.data.resultType, 'matrix');
  assert.equal(range.data.result.length, 2);
  assert.deepEqual(range.data.result[0].values, [[0, '1'], [1, '3']]);
  const aggregate = await executeCliCommand(context('json'), ".promql 'sum(requests) by (job)' 1000 1000 1000");
  assert.deepEqual(JSON.parse(aggregate.output).result.map((series) => series.metric.job).sort(), ['api', 'worker']);
  assert.match(range.output, /__name__/);
});

test('.flush, .compact full, and .checkpoint execute administrative operations', async () => {
  const ctx = context('json');
  await executeCliCommand(ctx, '.put admin:key durable');
  const flushed = await executeCliCommand(ctx, '.flush');
  assert.ok(flushed.data.flushedCount >= 1);
  assert.ok(flushed.data.files.every((file) => file.filePath.endsWith('.sst')));
  const singleCompaction = await executeCliCommand(ctx, '.compact');
  assert.equal(singleCompaction.data.full, false);
  const compacted = await executeCliCommand(ctx, '.compact full');
  assert.equal(compacted.data.full, true);
  assert.equal(typeof compacted.data.compactionCount, 'number');
  const checkpointDirectory = join(directory, 'checkpoint');
  const checkpoint = await executeCliCommand(ctx, `.checkpoint "${checkpointDirectory}"`);
  assert.equal(checkpoint.data.directory, resolve(checkpointDirectory));
  const metadata = JSON.parse(await fs.readFile(join(checkpointDirectory, 'CHECKPOINT'), 'utf8'));
  assert.ok(metadata.files.includes('CURRENT'));
  const recovered = await LSMStore.open(checkpointDirectory, { backgroundFlush: false, backgroundCompaction: false });
  try {
    assert.equal((await recovered.get('admin:key')).toString(), 'durable');
  } finally {
    await recovered.close();
  }
});

test('.inspect-sst reads a real flushed table, its metadata and Bloom filter, and verifies CRCs', async () => {
  await executeCliCommand(context(), '.put inspect:sst value');
  const flushed = await executeCliCommand(context('json'), '.flush');
  const path = flushed.data.files.at(-1).filePath;
  const inspected = await executeCliCommand(context('json'), `.inspect-sst "${path}"`);
  const data = JSON.parse(inspected.output);
  assert.equal(data.path, resolve(path));
  assert.equal(data.meta.entryCount >= 1, true);
  assert.equal(data.level, 0);
  assert.equal(typeof data.minKey, 'string');
  assert.equal(data.bloom.fillRatio > 0, true);
  assert.deepEqual(data.checksums, {
    valid: true,
    dataBlocks: data.meta.blockCount,
    verifiedBlocks: data.meta.blockCount + 3,
    footerVerified: true,
  });
  const table = await executeCliCommand(context(), `.inspect-sst "${path}"`);
  assert.match(table.output, /Meta block:/);
  assert.match(table.output, /Bloom fill ratio:/);
  assert.match(table.output, /CRC verification: OK/);
  const corruptPath = join(directory, 'corrupt.sst');
  const bytes = await fs.readFile(path);
  bytes[0] ^= 0xff;
  await fs.writeFile(corruptPath, bytes);
  await assert.rejects(executeCliCommand(context(), `.inspect-sst "${corruptPath}"`), /checksum mismatch/i);
});

test('.inspect-wal reports recovered records and checksum or truncation diagnostics', async () => {
  const path = join(directory, 'real.wal');
  const writer = new WALWriter(path);
  await writer.open();
  await writer.append(encodePut(1, Buffer.from('a'), Buffer.from('one')));
  await writer.append(encodePut(2, Buffer.from('b'), Buffer.from('two')));
  await writer.close();
  const clean = await executeCliCommand(context('json'), `.inspect-wal "${path}"`);
  assert.equal(clean.data.recoveredRecords, 2);
  assert.equal(clean.data.reason, null);
  assert.equal(clean.data.tornWrite, false);
  assert.deepEqual(clean.data.records, [{ type: 'put', seq: 1, key: 'a' }, { type: 'put', seq: 2, key: 'b' }]);
  assert.match(clean.output, /"recoveredRecords": 2/);
  const original = await fs.readFile(path);
  const corruptPath = join(directory, 'corrupt.wal');
  const corrupt = Buffer.from(original);
  corrupt[corrupt.length - 1] ^= 1;
  await fs.writeFile(corruptPath, corrupt);
  const damaged = await executeCliCommand(context(), `.inspect-wal "${corruptPath}"`);
  assert.equal(damaged.data.reason, 'checksum-mismatch');
  assert.equal(damaged.data.recoveredRecords, 1);
  assert.equal(damaged.data.tornWrite, true);
  assert.match(damaged.output, /Torn\/corrupted write: checksum-mismatch/);
  const tornPath = join(directory, 'torn.wal');
  await fs.writeFile(tornPath, original.subarray(0, original.length - 2));
  const torn = await executeCliCommand(context('json'), `.inspect-wal "${tornPath}"`);
  assert.equal(torn.data.reason, 'truncated-payload');
  assert.equal(torn.data.recoveredRecords, 1);
});

test('invalid commands and engine failures reject with actionable errors', async () => {
  await assert.rejects(executeCliCommand(context(), '.get'), /Usage: \.get <key>/);
  await assert.rejects(executeCliCommand(context(), '.put only-key'), /Usage: \.put/);
  await assert.rejects(executeCliCommand(context(), '.scan key nope'), /non-negative integer/);
  await assert.rejects(executeCliCommand(context(), '.compact everything'), /Usage: \.compact/);
  await assert.rejects(executeCliCommand(context(), '.inspect-wal missing.wal'), /ENOENT/);
  await assert.rejects(executeCliCommand(context(), 'SELECT * FROM absent;'), /Unknown table/);
  await assert.rejects(executeCliCommand(context(), '.explain'), /Usage: \.explain/);
  await assert.rejects(executeCliCommand(context(), '.promql'), /Usage: \.promql/);
  await assert.rejects(executeCliCommand(context(), '.promql requests 0 nope 1s'), /Invalid timestamp/);
  await assert.rejects(executeCliCommand(context('yaml'), '.help'), /Unknown format/);
  await assert.rejects(executeCliCommand(null, '.help'), /context must be an object/);
});

test('multiline SQL detection ignores terminators in strings, identifiers, and comments', () => {
  assert.equal(isSqlComplete('SELECT 1'), false);
  assert.equal(isSqlComplete('SELECT 1;'), true);
  assert.equal(isSqlComplete("SELECT ';'"), false);
  assert.equal(isSqlComplete("SELECT ';';"), true);
  assert.equal(isSqlComplete('SELECT "a;b";'), true);
  assert.equal(isSqlComplete('SELECT [a;b];'), true);
  assert.equal(isSqlComplete('SELECT 1; -- trailing ; comment'), true);
  assert.equal(isSqlComplete('SELECT 1; /* trailing ; comment */'), true);
  assert.equal(isSqlComplete('SELECT 1; /* open'), false);
  assert.equal(isSqlComplete('SELECT 1; SELECT 2'), false);
  assert.equal(isSqlComplete("SELECT 'it''s;ok';"), true);
});

test('interactive REPL buffers multiline SQL, prints tables and timing, and exits cleanly', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const error = new PassThrough();
  let stdout = '';
  let stderr = '';
  output.on('data', (chunk) => { stdout += chunk.toString(); });
  error.on('data', (chunk) => { stderr += chunk.toString(); });
  const running = runRepl({ store }, { input, output, error, banner: false });
  input.end([
    'CREATE TABLE repl_people (id INTEGER PRIMARY KEY,',
    'name TEXT);',
    "INSERT INTO repl_people VALUES (1, 'Grace');",
    'SELECT id,',
    'name FROM repl_people;',
    '.exit',
    '',
  ].join('\n'));
  await running;
  assert.equal(stderr, '');
  assert.match(stdout, /INSERT \(1 affected row\)/);
  assert.match(stdout, /Grace/);
  assert.match(stdout, /\(\d+\.\d{2} ms\)/);
  assert.match(stdout, /Bye\./);
  assert.match(stdout, /\.\.\.> /);
  assert.deepEqual((await store.get(Buffer.from('\u0000aegis:sql:v1:schema:repl_people'))) !== null, true);
});

test('one-shot --exec supports table, JSON, CSV, help, and failure exit codes', async () => {
  const data = join(directory, 'subprocess');
  const table = await runProcess(['--data', data, '--exec', 'SELECT 7 AS answer;']);
  assert.equal(table.code, 0, table.stderr);
  assert.match(table.stdout, /answer/);
  assert.match(table.stdout, /\+/);
  assert.equal(table.stderr, '');
  const json = await runProcess(['--data', data, '--format', 'json', '--exec', "SELECT 'x,y' AS value, NULL AS missing;"]);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).rows, [{ value: 'x,y', missing: null }]);
  const csv = await runProcess(['--data', data, '--format=csv', '--exec=SELECT 1 AS a, 2 AS b;']);
  assert.equal(csv.code, 0, csv.stderr);
  assert.equal(csv.stdout, 'a,b\n1,2\n');
  const put = await runProcess(['--data', data, '--exec', '.put scripted "hello world"']);
  assert.equal(put.code, 0, put.stderr);
  const get = await runProcess(['--data', data, '--format', 'json', '--exec', '.get scripted']);
  assert.equal(get.code, 0, get.stderr);
  assert.deepEqual(JSON.parse(get.stdout), { key: 'scripted', value: 'hello world' });
  const failure = await runProcess(['--data', data, '--exec', 'SELECT * FROM absent;']);
  assert.equal(failure.code, 1);
  assert.match(failure.stderr, /Unknown table/);
  assert.equal(failure.stdout, '');
  const help = await runProcess(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage:/);
  const invalid = await runProcess(['--format', 'xml', '--exec', 'SELECT 1;']);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /Unknown format/);
});

test('argument parser supports split and equals forms and rejects incomplete options', () => {
  assert.deepEqual(parseCliArguments(['--data=db', '--exec=.stats', '--format=json']), {
    data: 'db', exec: '.stats', format: 'json', help: false,
  });
  assert.deepEqual(parseCliArguments(['-h']), { data: './aegis-data', exec: null, format: 'table', help: true });
  assert.throws(() => parseCliArguments(['--data']), /requires a value/);
  assert.throws(() => parseCliArguments(['--wat']), /Unknown option/);
  assert.throws(() => parseCliArguments(['--exec=  ']), /must not be empty/);
});
