import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const exportTargets = Object.freeze({
  '.': './src/engine/index.mjs',
  './storage': './src/storage/index.mjs',
  './tsdb': './src/tsdb/index.mjs',
  './query': './src/query/executor.mjs',
  './security': './src/security/rbac.mjs',
  './server': './src/server/http-server.mjs',
  './ops': './src/ops/backup.mjs',
});
const expectedNamedExports = Object.freeze({
  '.': 'AegisEngine',
  './storage': 'LSMStore',
  './tsdb': 'PostingList',
  './query': 'QueryExecutor',
  './security': 'RBAC',
  './server': 'HTTPServer',
  './ops': 'createFullBackup',
});

/** @param {string} path */
async function read(path) {
  return fs.readFile(join(projectRoot, path), 'utf8');
}

const packageJson = JSON.parse(await read('package.json'));
const [readme, quickStart, startupSource, showcase, apiReference] = await Promise.all([
  read('README.md'),
  read('START_HERE.md'),
  read('aegis-start.mjs'),
  read('docs/showcase.html'),
  read('docs/API_REFERENCE.md'),
]);

test('package entry points resolve to real modules without adding dependencies', async () => {
  assert.equal(packageJson.main, './src/engine/index.mjs');
  assert.deepEqual(packageJson.exports, exportTargets);
  assert.equal(packageJson.scripts.test, 'node --test tests/**/*.test.mjs');
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.ok(!packageJson[field] || Object.keys(packageJson[field]).length === 0, `${field} must remain empty`);
  }

  for (const target of Object.values(exportTargets)) {
    const stat = await fs.stat(join(projectRoot, target));
    assert.ok(stat.isFile(), `${target} must be a file`);
    const module = await import(pathToFileURL(join(projectRoot, target)).href);
    assert.ok(Object.keys(module).length > 0, `${target} must export its public surface`);
  }
});

test('package self-references expose the documented root and subsystem APIs', async () => {
  for (const [subpath, exportName] of Object.entries(expectedNamedExports)) {
    const specifier = subpath === '.' ? 'aegis-db' : `aegis-db/${subpath.slice(2)}`;
    const module = await import(specifier);
    assert.equal(typeof module[exportName], 'function', `${specifier} must export ${exportName}`);
  }
});

test('README, Chinese quick-start, and startup source disclose every durability and compatibility boundary', () => {
  const documents = { 'README.md': readme, 'START_HERE.md': quickStart, 'aegis-start.mjs': startupSource };
  const requiredFragments = [
    'syncOnWrite: true', 'syncOnWrite: false', 'LSM KV', 'TSDB', 'WAL',
    'LSMStore.open()', 'aegis-start.mjs', 'BM25', 'Graph', 'HNSW', 'RTree',
    'close()', 'checkpoint()', 'SIGKILL', 'examples/game-backend/', 'LSM',
    '--tls', 'openssl', '--key', '--cert', '--data ./dir',
    "AegisEngine.open('./dir')", './dir/lsm', 'JSON+base64', 'MULTI', 'EXEC',
    'JavaScript MVCC API', 'Raft', 'Multi-Raft',
  ];
  for (const [path, content] of Object.entries(documents)) {
    for (const fragment of requiredFragments) {
      assert.ok(content.includes(fragment), `${path} is missing ${fragment}`);
    }
  }

  for (const fragment of ['single serial queue', 'non-atomic', 'single-statement', 'in-process simulators', 'multi-host networked consensus']) {
    assert.ok(readme.includes(fragment), `README.md is missing ${fragment}`);
  }
  for (const content of [quickStart, startupSource]) {
    for (const fragment of ['串行队列', '进程内模拟器', '多主机网络共识']) {
      assert.ok(content.includes(fragment), `Chinese disclosure is missing ${fragment}`);
    }
  }
  assert.ok(quickStart.includes('不是原子事务'));
  assert.ok(quickStart.includes('单条语句'));
  assert.ok(startupSource.includes('MULTI/EXEC 非原子'));
  assert.ok(startupSource.includes('单语句执行'));
});

test('README and showcase label benchmark scales, cache scope, and both Raft clocks', () => {
  for (const [path, content] of [['README.md', readme], ['docs/showcase.html', showcase]]) {
    for (const fragment of [
      'YCSB quick', 'warm microbenchmark', '48 records', '100 ops',
      '--full', '2,000 records', '5,000 ops', '128 KiB internal',
      '0.74%', '~15 MB', 'OS page cache', '12,500 v/s',
      '~1,133 commits/s', 'wall-clock',
    ]) assert.ok(content.includes(fragment), `${path} is missing ${fragment}`);
  }
  assert.match(readme, /OS page cache remains active/u);
  assert.match(showcase, /OS page cache active/u);
});

test('showcase remains self-contained with no external assets or runtime loads', () => {
  assert.doesNotMatch(showcase, /<(?:script|link|img|iframe|source|video|audio)\b[^>]*(?:src|href)\s*=/iu);
  assert.doesNotMatch(showcase, /@import|\bfetch\s*\(|(?:src|href)\s*=\s*["']\s*(?:https?:)?\/\//iu);
  assert.match(showcase, /<style>/u);
  assert.match(showcase, /<script>/u);
});

test('API reference documents every package entry point and the compatibility limits', () => {
  for (const [subpath, target] of Object.entries(exportTargets)) {
    assert.ok(apiReference.includes(target), `API reference is missing ${target}`);
    const specifier = subpath === '.' ? 'aegis-db' : `aegis-db/${subpath.slice(2)}`;
    assert.ok(apiReference.includes(`\`${specifier}\``), `API reference is missing ${specifier}`);
  }
  for (const fragment of [
    'syncOnWrite: false', 'un-checkpointed', 'single-statement',
    'JavaScript MVCC API', 'JSON+base64', 'single serial command queue',
    'non-atomic', 'in-process simulator', 'multi-host networked consensus',
  ]) assert.ok(apiReference.includes(fragment), `API reference is missing ${fragment}`);
});

test('changed user-facing files contain no personal filesystem paths or embedded private keys', () => {
  const changedText = [readme, quickStart, startupSource, showcase, apiReference, JSON.stringify(packageJson)].join('\n');
  assert.doesNotMatch(changedText, /[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/]|\/(?:home|Users)\/[^/\s`"'<>]+/u);
  assert.doesNotMatch(changedText, /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u);
});

test('real launcher prints the durability and compatibility banner and exits cleanly', { timeout: 30000 }, async () => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-honest-banner-'));
  try {
    const { stdout } = await execFileAsync(process.execPath, [
      'aegis-start.mjs', '--self-test', '--host', '127.0.0.1', '--port', '0', '--data-dir', directory,
    ], { cwd: projectRoot, timeout: 20000, windowsHide: true });
    for (const fragment of [
      'syncOnWrite: true', 'LSM KV', 'TSDB', 'syncOnWrite: false',
      'BM25/Graph/HNSW/RTree', 'SIGKILL', 'examples/game-backend/', 'openssl',
      '--key + --cert', '--data ./dir', "AegisEngine.open('./dir')", './dir/lsm',
      'JSON+base64', 'MULTI/EXEC 非原子', 'JavaScript MVCC API',
      'Raft/Multi-Raft 是进程内模拟器，不是多主机网络共识', '自检通过',
    ]) assert.ok(stdout.includes(fragment), `startup banner is missing ${fragment}`);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
