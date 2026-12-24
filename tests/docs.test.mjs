import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const requiredDocuments = [
  'README.md',
  'docs/WHITEPAPER.md',
  'docs/INTERNALS.md',
  'docs/API_REFERENCE.md',
  'docs/OPERATIONS.md',
];
const sourceDirectories = [
  'btree', 'cdc', 'cli', 'columnar', 'engine', 'geo', 'graph', 'ops', 'query',
  'raft', 'rpc', 'search', 'security', 'server', 'storage', 'tsdb', 'vector',
];
const exampleFiles = [
  'examples/game-backend/game-service.mjs',
  'examples/game-backend/load-sim.mjs',
  'examples/game-backend/server.mjs',
  'examples/iot-telemetry/telemetry-service.mjs',
  'examples/iot-telemetry/server.mjs',
  'examples/semantic-notes/notes-service.mjs',
  'examples/semantic-notes/server.mjs',
];

/** @param {string} path */
async function read(path) {
  return fs.readFile(join(projectRoot, path), 'utf8');
}

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** @param {string} markdown @param {string} heading */
function moduleSection(markdown, heading) {
  const marker = `## \`${heading}\``;
  const start = markdown.indexOf(marker);
  assert.notEqual(start, -1, `missing API module section ${heading}`);
  const remainder = markdown.slice(start + marker.length);
  const end = remainder.search(/\n## /u);
  return end === -1 ? remainder : remainder.slice(0, end);
}

/** @param {string} heading */
function slugify(heading) {
  return heading.trim().toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{Letter}\p{Number}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

const documents = Object.fromEntries(await Promise.all(
  requiredDocuments.map(async (path) => [path, await read(path)]),
));
const sourceFiles = (await Promise.all(sourceDirectories.map(async (directory) => {
  const names = await fs.readdir(join(projectRoot, 'src', directory));
  return names.filter((name) => name.endsWith('.mjs')).sort()
    .map((name) => `src/${directory}/${name}`);
}))).flat().sort();
const moduleFiles = [...sourceFiles, ...exampleFiles].sort();

test('required documentation is substantive and contains no placeholder prose', () => {
  for (const path of requiredDocuments) {
    assert.ok(documents[path].length > 4000, `${path} is too short to cover its required subject`);
    assert.match(documents[path], /^# /u, `${path} needs a title`);
    assert.doesNotMatch(documents[path], /\b(?:TODO|TBD|FIXME|lorem ipsum|coming soon|placeholder prose)\b/iu, path);
  }
  assert.ok(documents['docs/API_REFERENCE.md'].length > 50_000);
  assert.ok(documents['docs/OPERATIONS.md'].length > 12_000);
});

test('all relative Markdown links and repository paths resolve', async () => {
  for (const [path, markdown] of Object.entries(documents)) {
    const headings = new Set([...markdown.matchAll(/^#{1,6}\s+(.+)$/gmu)].map((match) => slugify(match[1])));
    for (const match of markdown.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const target = match[1].trim();
      if (/^(?:https?:|mailto:|#)/u.test(target)) {
        if (target.startsWith('#')) assert.ok(headings.has(slugify(target.slice(1))), `${path}: missing ${target}`);
        continue;
      }
      const [filePart, anchor] = target.split('#');
      const resolved = resolve(dirname(join(projectRoot, path)), filePart);
      const stat = await fs.stat(resolved);
      assert.ok(stat.isFile(), `${path}: link is not a file: ${target}`);
      if (anchor && filePart.endsWith('.md')) {
        const linked = await fs.readFile(resolved, 'utf8');
        const linkedHeadings = new Set([...linked.matchAll(/^#{1,6}\s+(.+)$/gmu)].map((heading) => slugify(heading[1])));
        assert.ok(linkedHeadings.has(anchor), `${path}: missing anchor ${target}`);
      }
    }
    for (const match of markdown.matchAll(/`((?:src|tests|benchmarks|docs|specs)\/[^`\s]+)`/g)) {
      const referenced = match[1].replace(/[.,;:]$/u, '');
      await fs.access(join(projectRoot, referenced));
    }
  }
});

test('API reference has a section for every source module', () => {
  const api = documents['docs/API_REFERENCE.md'];
  for (const path of moduleFiles) moduleSection(api, path);
});

test('API reference documents every named export and every public class member', async (t) => {
  const api = documents['docs/API_REFERENCE.md'];
  for (const path of moduleFiles) {
    if (path === 'src/storage/index.mjs' || path === 'src/engine/index.mjs') continue;
    const section = moduleSection(api, path);
    const module = await import(pathToFileURL(join(projectRoot, path)).href);
    for (const [exportName, value] of Object.entries(module)) {
      if (exportName === 'default') continue;
      assert.ok(new RegExp(`\\b${escapeRegExp(exportName)}\\b`, 'u').test(section), `${path}: undocumented export ${exportName}`);
      if (typeof value !== 'function' || !/^class\s/u.test(Function.prototype.toString.call(value))) continue;
      const staticMembers = Object.getOwnPropertyNames(value)
        .filter((name) => !['length', 'name', 'prototype'].includes(name) && !name.startsWith('_'));
      const instanceMembers = Object.getOwnPropertyNames(value.prototype)
        .filter((name) => name !== 'constructor' && !name.startsWith('_'));
      for (const name of [...staticMembers, ...instanceMembers]) {
        assert.ok(section.includes(`\`${name}`), `${path}: ${exportName}.${name} is undocumented`);
      }
    }
    assert.ok(section.includes('default') || !Object.hasOwn(module, 'default'), `${path}: default export is undocumented`);
  }
  assert.ok(moduleSection(api, 'src/storage/index.mjs').includes('Re-exports'));
  assert.ok(moduleSection(api, 'src/engine/index.mjs').includes('Re-exports'));
  assert.ok(Object.keys(await import(pathToFileURL(join(projectRoot, 'src/storage/index.mjs')).href)).length > 50);
});

test('API reference includes every option property read by public modules', async () => {
  const api = documents['docs/API_REFERENCE.md'];
  const exceptions = new Map([
    ['src/server/dashboard.mjs', new Set()],
  ]);
  for (const path of moduleFiles) {
    if (exceptions.has(path)) continue;
    const source = await read(path);
    const section = moduleSection(api, path);
    const optionNames = new Set([...source.matchAll(/\boptions\.([A-Za-z_$][\w$]*)/g)].map((match) => match[1]));
    for (const name of optionNames) {
      assert.ok(section.includes(name), `${path}: option ${name} is undocumented`);
    }
  }
});

test('HTTP reference covers every registered route and method', async () => {
  const source = await read('src/server/http-server.mjs');
  const api = moduleSection(documents['docs/API_REFERENCE.md'], 'src/server/http-server.mjs');
  const routesBlock = /const ROUTES = Object\.freeze\(\{([\s\S]*?)\}\);/u.exec(source)[1];
  const routes = [...routesBlock.matchAll(/'([^']+)': \['([^']+)'\]/g)];
  assert.ok(routes.length >= 15);
  for (const [, path, method] of routes) {
    assert.ok(api.includes(path), `missing HTTP route ${path}`);
    assert.ok(api.includes(method), `missing HTTP method ${method} for ${path}`);
  }
  for (const [path, methods] of [['/api/v1/kv/:key', ['GET', 'PUT', 'DELETE']]]) {
    for (const method of methods) assert.ok(api.includes(`\`${method} ${path}\``));
  }
});

test('RESP reference covers every advertised command', async () => {
  const source = await read('src/server/resp-server.mjs');
  const api = moduleSection(documents['docs/API_REFERENCE.md'], 'src/server/resp-server.mjs');
  const block = /const COMMAND_NAMES = \[([\s\S]*?)\];/u.exec(source)[1];
  const commands = [...block.matchAll(/'([A-Z]+)'/g)].map((match) => match[1]);
  assert.ok(commands.length >= 50);
  for (const command of commands) {
    assert.ok(new RegExp(`\\b${command}\\b`, 'u').test(api), `missing RESP ${command}`);
  }
});

test('CLI reference covers help commands, exported helpers, and invocation options', async () => {
  const source = await read('src/cli/aegis-cli.mjs');
  const api = moduleSection(documents['docs/API_REFERENCE.md'], 'src/cli/aegis-cli.mjs');
  const helpBlock = /const HELP = \[([\s\S]*?)\];/u.exec(source)[1];
  const commands = [...helpBlock.matchAll(/\['(\.[^']+)'/g)].map((match) => match[1]);
  assert.ok(commands.length >= 15);
  for (const usage of commands) {
    const command = usage.split(/\s/u)[0];
    assert.ok(api.includes(`\`${command}`), `missing CLI ${command}`);
  }
  for (const name of ['.exit', '--data', '--exec', '--format', '--help']) assert.ok(api.includes(name));
});

test('whitepaper covers required designs and repeats the checked-in benchmark measurements', async () => {
  const whitepaper = documents['docs/WHITEPAPER.md'];
  for (const topic of [
    'Design goals', 'Dual-engine architecture', 'MVCC and SSI-style isolation',
    'Raft and deterministic chaos methodology', 'Multi-Raft Percolator 2PC',
    'Measured benchmark highlights', 'Design trade-offs and limits',
    'LSMStore', 'TSDB', 'SnapshotRegistry', 'TransactionManager', 'RaftSimulator',
    'MultiRaftCluster', 'PercolatorTransaction', 'crashAfterPrimaryCommit',
  ]) assert.ok(whitepaper.includes(topic), `whitepaper missing ${topic}`);
  assert.ok((whitepaper.match(/```mermaid/g) ?? []).length >= 2);

  const report = await read('benchmarks/REPORT.md');
  const rows = [...report.matchAll(/^\| ([A-F]) \| [^|]+ \| ([\d.]+) \| [\d.]+ \| [\d.]+ \| ([\d.]+) \|/gmu)];
  assert.equal(rows.length, 6);
  for (const [, workload, throughput, p99] of rows) {
    const formattedThroughput = Number(throughput).toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
    assert.ok(whitepaper.includes(`YCSB ${workload}`));
    assert.ok(whitepaper.includes(formattedThroughput));
    assert.ok(whitepaper.includes(p99));
  }
  for (const value of ['35,657.576', '8.487', '1.885', '1.468', '8.290', '104.167', '379.099', '13 ms']) {
    assert.ok(whitepaper.includes(value), `whitepaper benchmark missing ${value}`);
  }
  assert.ok(whitepaper.includes('../benchmarks/REPORT.md'));
});

test('internals documents exact binary layouts and both query pipelines', () => {
  const internals = documents['docs/INTERNALS.md'];
  for (const topic of [
    '32,768-byte blocks', 'masked CRC32C', 'FULL=1', 'FIRST=2', 'MIDDLE=3', 'LAST=4',
    'restartOffset', 'BlockHandle, 12 bytes', '0x4d4c4241', '48-byte footer',
    '0xAE615DB1557AB1E0', 'VersionEdit', 'CURRENT', '64-byte big-endian header',
    'AGR1', 'Delta-of-delta timestamps', 'Float64 XOR values', 'AGPL',
    'ARRAY_CONTAINER_LIMIT', 'AGTB', 'head.wal', 'SQL and PromQL pipelines',
    'SqlLexer', 'LogicalPlanner', 'CostBasedOptimizer', 'PromQLExecutor',
  ]) assert.ok(internals.includes(topic), `internals missing ${topic}`);
  assert.ok((internals.match(/```mermaid/g) ?? []).length >= 2);
  for (const diagram of ['WAL fragment header: 7 bytes', 'offset size encoding', 'sample 0: signed timestamp', '0      4    bytes']) {
    assert.ok(internals.includes(diagram));
  }
});

test('operations covers tuning, recovery, backup, monitoring, and real commands', async () => {
  const operations = documents['docs/OPERATIONS.md'];
  for (const topic of [
    'Getting started', 'writeBufferSize', 'l0FileTrigger', 'blockCacheSize',
    'retentionMs', 'retentionTiers', 'downsample', 'Backup, checkpoint, and restore',
    'store.checkpoint', 'Coordinated LSM + TSDB backup', 'Restore into a new directory',
    'WAL and manifest damage', 'SSTable damage', 'TSDB block damage',
    'WALReader', 'verifyChecksum', 'Monitoring and Prometheus',
    'aegis_http_request_duration_seconds', 'AegisDBL0Backlog', 'histogram_quantile',
    'npm test', 'node benchmarks/run-all.mjs --quick', 'node --test tests/docs.test.mjs',
  ]) assert.ok(operations.includes(topic), `operations missing ${topic}`);
  assert.ok(operations.includes('head.wal'));
  assert.ok(operations.includes('CHECKPOINT'));
  assert.ok(operations.includes('walDiscardedBytes'));
  const packageJson = JSON.parse(await read('package.json'));
  assert.equal(packageJson.scripts.test, 'node --test tests/**/*.test.mjs');
  await fs.access(join(projectRoot, 'benchmarks/run-all.mjs'));
  await fs.access(join(projectRoot, 'benchmarks/optimization-profile.mjs'));
});

test('README links every guide and shows working quick-start and verification commands', () => {
  const readme = documents['README.md'];
  for (const path of requiredDocuments.slice(1)) assert.ok(readme.includes(`](${path})`));
  for (const path of ['ARCHITECTURE.md', 'docs/AUDIT_REPORT.md', 'docs/OPTIMIZATION_LOG.md', 'benchmarks/REPORT.md']) {
    assert.ok(readme.includes(`](${path})`));
  }
  for (const text of [
    'Node.js 24', 'zero-dependency', 'node src/cli/aegis-cli.mjs',
    'LSMStore.open', 'npm test', 'node --test tests/docs.test.mjs',
    'node benchmarks/run-all.mjs --quick', '```mermaid', 'LSMStore.checkpoint()',
  ]) assert.ok(readme.includes(text), `README missing ${text}`);
});

test('source imports remain zero-dependency Node.js built-ins or relative ESM modules', async () => {
  for (const path of moduleFiles) {
    const source = await read(path);
    for (const match of source.matchAll(/(?:from\s+|import\s*)['"]([^'"]+)['"]/g)) {
      const specifier = match[1];
      assert.ok(specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../'), `${path}: external import ${specifier}`);
    }
  }
});
