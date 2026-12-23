import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  BTreeActionGenerator,
  CDCActionGenerator,
  FUZZ_DOMAINS,
  FaultActionGenerator,
  FaultInjector,
  FuzzHarness,
  FuzzOracleError,
  LsmActionGenerator,
  QueryActionGenerator,
  SeededRandom,
  TSDBActionGenerator,
  createActionGenerators,
  delayFlush,
  flipBytes,
  generateActionSequence,
  parseArguments,
  runFuzzHarness,
  runMultiSeedSweep,
  shrinkActions,
  shrinkWithStats,
  truncateWalSuffix,
  unexpectedReopen,
  verifyPromQLRoundTrip,
  verifySqlRoundTrip,
} from '../benchmarks/fuzz-harness.mjs';
import { LSMStore } from '../src/storage/lsm-store.mjs';
import { WALReader, WALWriter, decodeRecord, encodePut } from '../src/storage/wal.mjs';

const execFileAsync = promisify(execFile);
const projectRoot = fileURLToPath(new URL('../', import.meta.url));

/** @param {import('node:test').TestContext} t @param {string} [prefix='aegis-fuzz-test-'] */
async function temporaryDirectory(t, prefix = 'aegis-fuzz-test-') {
  const directory = await fs.mkdtemp(join(tmpdir(), prefix));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {string} path */
async function writeFaultWal(path) {
  const writer = new WALWriter(path, { syncOnWrite: true });
  await writer.open();
  await writer.appendBatch([
    encodePut(1, Buffer.from('a'), Buffer.from('first')),
    encodePut(2, Buffer.from('b'), Buffer.from('second')),
    encodePut(3, Buffer.from('c'), Buffer.from('third')),
  ]);
  await writer.close();
}

test('all action generators are seeded, serializable, reproducible, and structurally complete', () => {
  const first = generateActionSequence({ seed: 0xdecafbad, steps: 240 });
  const second = generateActionSequence({ seed: 0xdecafbad, steps: 240 });
  assert.deepEqual(first, second);
  assert.deepEqual(JSON.parse(JSON.stringify(first)), first);
  assert.notDeepEqual(first, generateActionSequence({ seed: 0xdecafbac, steps: 240 }));
  assert.deepEqual(new Set(first.map((action) => action.domain)), new Set(FUZZ_DOMAINS));
  assert.ok(first.every((action) => typeof action.type === 'string' && action.type.length > 0));

  assert.deepEqual(new Set(first.filter((action) => action.domain === 'lsm').map((action) => action.type)), new Set([
    'put', 'transaction', 'delete', 'delayFlush', 'flush', 'compact', 'reopen',
  ]));
  assert.deepEqual(new Set(first.filter((action) => action.domain === 'btree').map((action) => action.type)), new Set([
    'put', 'delete', 'flush', 'reopen',
  ]));
  assert.deepEqual(new Set(first.filter((action) => action.domain === 'tsdb').map((action) => action.type)), new Set([
    'ingest', 'delete', 'flush', 'compact', 'rollup', 'reopen',
  ]));
  assert.deepEqual(new Set(first.filter((action) => action.domain === 'cdc').map((action) => action.type)), new Set([
    'put', 'delete', 'commit', 'reopen',
  ]));
  assert.ok(first.some((action) => action.domain === 'cdc' && action.duplicate === true));
  assert.deepEqual(new Set(first.filter((action) => action.domain === 'query').map((action) => action.type)), new Set([
    'sql', 'promql',
  ]));
  assert.deepEqual(new Set(first.filter((action) => action.domain === 'fault').map((action) => action.type)), new Set([
    'truncateWal', 'flipBytes',
  ]));

  const generators = createActionGenerators(19);
  assert.deepEqual(Object.keys(generators), FUZZ_DOMAINS);
  assert.deepEqual(generators.lsm.next(), new LsmActionGenerator(19).next());
  assert.deepEqual(generators.btree.generate(), new BTreeActionGenerator(19).generate());
  assert.deepEqual(generators.tsdb.next(), new TSDBActionGenerator(19).next());
  assert.deepEqual(generators.cdc.next(), new CDCActionGenerator(19).next());
  assert.deepEqual(generators.query.next(), new QueryActionGenerator(19).next());
  assert.deepEqual(generators.fault.next(), new FaultActionGenerator(19).next());
  assert.deepEqual(generateActionSequence(7, 3, ['kv']), generateActionSequence({ seed: 7, steps: 3, domains: ['kv'] }));
  assert.equal(generateActionSequence({ steps: 0 }).length, 0);
  assert.throws(() => generateActionSequence({ domains: ['unknown'] }), RangeError);
  assert.throws(() => generateActionSequence({ steps: -1 }), RangeError);
});

test('SQL and PromQL generators preserve ASTs through canonical roundtrips', async () => {
  const actions = generateActionSequence({ seed: 9182, steps: 160, domains: ['query'] });
  const sql = actions.filter((action) => action.type === 'sql');
  const promql = actions.filter((action) => action.type === 'promql');
  assert.equal(sql.length, 80);
  assert.equal(promql.length, 80);
  for (const action of sql) {
    const { ast, canonical } = verifySqlRoundTrip(action.source);
    assert.equal(typeof canonical, 'string');
    assert.deepEqual(verifySqlRoundTrip(canonical).ast, ast);
  }
  for (const action of promql) {
    const { ast, canonical } = verifyPromQLRoundTrip(action.source);
    assert.equal(typeof canonical, 'string');
    assert.deepEqual(verifyPromQLRoundTrip(canonical).ast, ast);
  }
  const report = await runFuzzHarness({ seed: 9182, steps: 160, domains: ['query'] });
  assert.equal(report.verified.query, 160);
});

test('delta-debugging shrinks an injected dummy bug to a minimal reproducer', async () => {
  const actions = Array.from({ length: 16 }, (_, id) => ({ domain: 'dummy', type: 'action', id }));
  const evaluations = [];
  const minimized = await shrinkActions(actions, (candidate) => (
    candidate.some((action) => action.id === 3) && candidate.some((action) => action.id === 11)
  ), { onEvaluation: (candidate, failing) => evaluations.push({ candidate, failing }) });
  assert.deepEqual(minimized.map((action) => action.id), [3, 11]);
  for (const removed of minimized) {
    const candidate = minimized.filter((action) => action !== removed);
    assert.equal(candidate.some((action) => action.id === 3) && candidate.some((action) => action.id === 11), false);
  }
  assert.ok(evaluations.length > actions.length);
  assert.equal(evaluations[0].candidate, actions);
  assert.equal(evaluations[0].failing, true);

  const withStats = await shrinkWithStats(actions, (candidate) => {
    if (candidate.some((action) => action.id === 5)) throw new Error('injected crash');
    return false;
  });
  assert.deepEqual(withStats.actions.map((action) => action.id), [5]);
  assert.equal(withStats.originalLength, actions.length);
  assert.ok(withStats.evaluations > 0);
  await assert.rejects(shrinkActions(actions, () => false), /does not reproduce/);
});

test('truncated WAL suffixes recover their valid prefix and flipped bytes are deterministic', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'suffix.wal');
  await writeFaultWal(path);
  const originalSize = (await fs.stat(path)).size;
  const truncation = await truncateWalSuffix(path, 5);
  assert.deepEqual(truncation, {
    path,
    originalSize,
    truncatedSize: originalSize - 5,
    removedBytes: 5,
  });
  const reader = new WALReader(path);
  const recovered = await reader.readAll();
  assert.notEqual(recovered.diagnostics.reason, null);
  assert.equal(recovered.length, 2);
  assert.deepEqual(recovered.map((record) => decodeRecord(record).key.toString()), ['a', 'b']);
  await reader.truncateToValid();
  assert.equal((await reader.readAll()).diagnostics.reason, null);

  const firstPath = join(directory, 'first.bin');
  const secondPath = join(directory, 'second.bin');
  const original = Buffer.from(Array.from({ length: 128 }, (_, index) => index));
  await fs.writeFile(firstPath, original);
  await fs.writeFile(secondPath, original);
  const injector = new FaultInjector({ seed: 771 });
  const first = await injector.flipBytes(firstPath, { count: 8, mask: 0x80 });
  const second = await injector.flipBytes(secondPath, { count: 8, mask: 0x80 });
  assert.deepEqual(first.flips, second.flips);
  assert.deepEqual(await fs.readFile(firstPath), await fs.readFile(secondPath));
  assert.equal(first.flips.length, 8);
  assert.equal(new Set(first.flips.map((flip) => flip.offset)).size, 8);
  for (const flip of first.flips) assert.equal(flip.after, flip.before ^ 0x80);
  const beforeExplicitFlip = (await fs.readFile(firstPath))[0];
  await flipBytes(firstPath, { offset: 0, mask: 1 });
  assert.equal((await fs.readFile(firstPath))[0], beforeExplicitFlip ^ 1);
  await assert.rejects(truncateWalSuffix(firstPath, 1000), RangeError);
  await assert.rejects(flipBytes(firstPath, { offset: 1000 }), RangeError);
  await assert.rejects(flipBytes(firstPath, { count: 1000 }), RangeError);
});

test('unexpected reopen and delayed flush helpers preserve operations and restore wrappers', async (t) => {
  const calls = [];
  const delayed = delayFlush(async (value) => {
    calls.push(`flush:${value}`);
    return value * 2;
  }, 25, {
    sleep: async (milliseconds) => {
      calls.push(`delay:${milliseconds}`);
    },
  });
  assert.equal(await delayed(4), 8);
  assert.deepEqual(calls, ['delay:25', 'flush:4']);

  const target = {
    calls: 0,
    async flush() { this.calls += 1; },
  };
  const originalFlush = target.flush;
  const restore = delayFlush(target, 0, { sleep: async () => undefined });
  assert.notEqual(target.flush, originalFlush);
  await target.flush();
  assert.equal(target.calls, 1);
  restore();
  restore();
  assert.equal(target.flush, originalFlush);

  const directory = await temporaryDirectory(t);
  const options = {
    backgroundFlush: false,
    backgroundCompaction: false,
    closeFlush: false,
    syncOnWrite: false,
  };
  let store = await LSMStore.open(directory, options);
  await store.put('durable', 'wal-value');
  store = await unexpectedReopen(store, () => LSMStore.open(directory, options));
  t.after(() => store.close().catch(() => undefined));
  assert.deepEqual(await store.get('durable'), Buffer.from('wal-value'));
});

test('a torn final LSM WAL record loses only that record after reopen', async (t) => {
  const directory = await temporaryDirectory(t);
  const options = {
    backgroundFlush: false,
    backgroundCompaction: false,
    closeFlush: false,
    syncOnWrite: true,
  };
  let store = await LSMStore.open(directory, options);
  await store.put('complete', 'survives');
  await store.put('torn', 'discarded');
  const walPath = store.wal.path;
  await store.close();
  await truncateWalSuffix(walPath, 1);

  store = await LSMStore.open(directory, options);
  t.after(() => store.close().catch(() => undefined));
  assert.deepEqual(await store.get('complete'), Buffer.from('survives'));
  assert.equal(await store.get('torn'), null);
  assert.ok(store.stats().wal.recovery.some((diagnostic) => diagnostic.reason !== null));
});

test('model-based KV and CDC runs reproduce final state and all oracle counts', async () => {
  const options = { seed: 2024, steps: 126, domains: ['kv', 'cdc'] };
  const first = await new FuzzHarness(options).run();
  const second = await runFuzzHarness(options);
  assert.deepEqual(first, second);
  assert.equal(first.ok, true);
  assert.equal(first.steps, 126);
  assert.ok(first.verified.lsm > 0);
  assert.ok(first.verified.btree > 0);
  assert.ok(first.verified.cdc > 0);
  assert.ok(first.final.cdcEvents > 0);
  assert.equal(Object.values(first.verified).reduce((sum, count) => sum + count, 0), 126);
});

test('fast multi-seed sweep reports zero crashes and zero model-oracle mismatches', { timeout: 120_000 }, async () => {
  const seeds = [1, 5, 42, 99, 31337];
  const report = await runMultiSeedSweep({ seeds, steps: 70 });
  assert.equal(report.ok, true);
  assert.deepEqual(report.seeds, seeds);
  assert.deepEqual(report.failures, []);
  assert.equal(report.runs.length, seeds.length);
  for (const run of report.runs) {
    assert.equal(run.ok, true);
    assert.equal(run.steps, 70);
    assert.equal(Object.values(run.verified).reduce((sum, count) => sum + count, 0), 70);
    for (const domain of FUZZ_DOMAINS) assert.ok(run.verified[domain] > 0, `${domain} was not exercised`);
  }
});

test('CLI accepts the specified seed and step options and emits a successful JSON report', async () => {
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ['benchmarks/fuzz-harness.mjs', '--seed=17', '--steps', '36'],
    { cwd: projectRoot, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
  );
  assert.equal(stderr, '');
  const report = JSON.parse(stdout);
  assert.equal(report.ok, true);
  assert.equal(report.seed, 17);
  assert.equal(report.steps, 36);
  assert.equal(report.domains.length, FUZZ_DOMAINS.length);

  const help = await execFileAsync(process.execPath, ['benchmarks/fuzz-harness.mjs', '--help'], { cwd: projectRoot });
  assert.match(help.stdout, /--seed <n>/);
  assert.match(help.stdout, /--steps <k>/);
  assert.deepEqual(parseArguments(['--seed', '-4', '--steps=0', '--domains', 'kv,query']), {
    seed: -4,
    steps: 0,
    domains: ['lsm', 'btree', 'query'],
    keepDirectory: false,
    help: false,
  });
  assert.throws(() => parseArguments(['--seed']), RangeError);
  assert.throws(() => parseArguments(['--steps', 'nope']), RangeError);
  assert.throws(() => parseArguments(['--unknown']), RangeError);
});

test('failures identify the exact action and provide a replay command', async () => {
  const actions = [{ domain: 'lsm', type: 'not-a-real-action' }];
  await assert.rejects(runFuzzHarness({ seed: 73, actions }), (error) => {
    assert.ok(error instanceof FuzzOracleError);
    assert.equal(error.seed, 73);
    assert.equal(error.actionIndex, 0);
    assert.deepEqual(error.action, actions[0]);
    assert.match(error.replay, /--seed 73 --steps 1/);
    assert.ok(error.cause instanceof RangeError);
    return true;
  });
  assert.ok(new SeededRandom(1).nextUint32() >= 0);
});
