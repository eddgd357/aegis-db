import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const documentPaths = [
  'README.md',
  'ARCHITECTURE.md',
  'docs/API_REFERENCE.md',
  'docs/INTERNALS.md',
  'docs/EVOLUTION_LOG.md',
  'docs/showcase.html',
];

/** @param {string} path */
async function read(path) {
  return fs.readFile(join(projectRoot, path), 'utf8');
}

/** @param {string} directory @returns {Promise<string[]>} */
async function moduleFiles(directory) {
  const entries = await fs.readdir(join(projectRoot, directory), { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return moduleFiles(path);
    return entry.isFile() && entry.name.endsWith('.mjs') ? [path] : [];
  }));
  return files.flat();
}

/** @param {string} markdown @param {string} heading */
function moduleSection(markdown, heading) {
  const marker = `## \`${heading}\``;
  const start = markdown.indexOf(marker);
  assert.notEqual(start, -1, `Missing API section ${heading}`);
  const remainder = markdown.slice(start + marker.length);
  const end = remainder.search(/\n## /u);
  return end === -1 ? remainder : remainder.slice(0, end);
}

/** @param {number} value */
function measurement(value) {
  return Number(value).toLocaleString('en-US', {
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
  });
}

/** @param {string} source @param {string} attribute */
function htmlAttribute(source, attribute) {
  const match = source.match(new RegExp(`\\b${attribute}="([^"]*)"`, 'u'));
  return match?.[1];
}

class FakeClassList {
  /** @param {string} [names] */
  constructor(names = '') {
    this.names = new Set(names.split(/\s+/u).filter(Boolean));
  }

  /** @param {string} name */
  add(name) { this.names.add(name); }

  /** @param {string} name */
  remove(name) { this.names.delete(name); }

  /** @param {string} name */
  contains(name) { return this.names.has(name); }

  /** @param {string} name @param {boolean} force */
  toggle(name, force) {
    if (force) this.names.add(name);
    else this.names.delete(name);
    return force;
  }
}

class FakeElement {
  /** @param {{ id?: string, classes?: string, attributes?: Record<string, string>, dataset?: Record<string, string>, hidden?: boolean }} [options] */
  constructor(options = {}) {
    this.id = options.id ?? '';
    this.classList = new FakeClassList(options.classes);
    this.attributes = { ...(options.attributes ?? {}) };
    this.dataset = { ...(options.dataset ?? {}) };
    this.hidden = options.hidden ?? false;
    this.textContent = this.attributes['data-en'] ?? '';
    this.tabIndex = Number(this.attributes.tabindex ?? 0);
    this.listeners = new Map();
    this.focused = false;
  }

  /** @param {string} name */
  getAttribute(name) { return this.attributes[name] ?? null; }

  /** @param {string} name @param {string} value */
  setAttribute(name, value) { this.attributes[name] = value; }

  /** @param {string} type @param {(event?: object) => unknown} listener */
  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  /** @param {string} type @param {object} [event] */
  async dispatch(type, event = {}) {
    for (const listener of this.listeners.get(type) ?? []) await listener(event);
  }

  focus() { this.focused = true; }
}

/** @param {string} html */
function fakeDocument(html) {
  const byId = new Map();
  const elements = [];
  for (const match of html.matchAll(/<([a-z][\w-]*)\b[^>]*>/giu)) {
    const source = match[0];
    const classes = htmlAttribute(source, 'class') ?? '';
    if (!/\bid="/u.test(source) && !/\bdata-en="/u.test(source)
      && !/(?:^|\s)(?:tab|panel|copy-btn)(?:\s|$)/u.test(classes)) continue;
    const element = new FakeElement({
      id: htmlAttribute(source, 'id'),
      classes,
      attributes: Object.fromEntries([...source.matchAll(/([\w-]+)="([^"]*)"/gu)].map((item) => [item[1], item[2]])),
      dataset: Object.fromEntries([...source.matchAll(/data-([\w-]+)="([^"]*)"/gu)].map((item) => [item[1], item[2]])),
      hidden: /\shidden(?:\s|>)/u.test(source),
    });
    elements.push(element);
    if (element.id) byId.set(element.id, element);
  }
  const translations = elements.filter((element) => element.getAttribute('data-en') !== null);
  const tabs = elements.filter((element) => element.classList.contains('tab'));
  const panels = elements.filter((element) => element.classList.contains('panel'));
  const copies = elements.filter((element) => element.classList.contains('copy-btn'));
  for (const element of copies) element.textContent = 'Copy';
  return {
    byId,
    translations,
    tabs,
    panels,
    copies,
    document: {
      documentElement: { lang: 'en' },
      getElementById(id) { return byId.get(id); },
      querySelectorAll(selector) {
        if (selector === '[data-en]') return translations;
        if (selector === '.tab') return tabs;
        if (selector === '.panel') return panels;
        if (selector === '.copy-btn') return copies;
        throw new Error(`Unexpected selector: ${selector}`);
      },
    },
  };
}

const documents = Object.fromEntries(await Promise.all(
  documentPaths.map(async (path) => [path, await read(path)]),
));
const vectorReport = await read('benchmarks/VECTOR_REPORT.md');
const sourceFiles = await moduleFiles('src');
const sourceDirectories = (await fs.readdir(join(projectRoot, 'src'), { withFileTypes: true }))
  .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
const topLevelFiles = sourceFiles.filter((path) => path.split('/').length === 3);
const internalFiles = sourceFiles.filter((path) => path.split('/').length > 3);

test('documentation reports the exact source module inventory', () => {
  assert.equal(sourceDirectories.length, 18);
  assert.equal(sourceFiles.length, 97);
  assert.equal(topLevelFiles.length, 61);
  assert.equal(internalFiles.length, 36);
  assert.equal(internalFiles.filter((path) => path.startsWith('src/query/')).length, 29);
  assert.equal(internalFiles.filter((path) => path.startsWith('src/tsdb/')).length, 7);
  for (const path of ['README.md', 'ARCHITECTURE.md', 'docs/INTERNALS.md']) {
    assert.match(documents[path], /97 `?\.mjs`? modules?/u, path);
    assert.match(documents[path], /18 (?:source )?(?:directories|dirs)/u, path);
    assert.ok(documents[path].includes('61'), path);
    assert.ok(documents[path].includes('36'), path);
  }
  assert.ok(documents['docs/API_REFERENCE.md'].includes('all 61 top-level source modules'));
  assert.ok(documents['docs/showcase.html'].includes('97 modules · 18 dirs'));
  for (const path of ['src/query/optimizer/', 'src/query/executor/', 'src/tsdb/compression/']) {
    assert.ok(documents['ARCHITECTURE.md'].includes(path));
    assert.ok(documents['README.md'].includes(path));
  }
});

test('all verified test totals agree with the latest full-suite record', () => {
  const match = documents['README.md'].match(/verification suite currently passes \*\*(\d+)\/(\d+) tests\*\*/u);
  assert.ok(match, 'README must contain a verified full-suite total');
  assert.equal(match[1], match[2]);
  const total = match[1];
  assert.ok(Number(total) >= 1092, 'The total must include this regression suite');
  for (const path of documentPaths) assert.ok(documents[path].includes(total), `${path} has a stale test total`);
  assert.ok(documents['docs/showcase.html'].includes(`id="testCountBadge">${total} tests`));
  assert.match(documents['docs/EVOLUTION_LOG.md'], new RegExp(`npm test\` passed ${total}/${total} tests.*exit code 0`, 'u'));
});

test('README, architecture, and showcase cover every v2 feature and example', () => {
  const required = {
    'README.md': ['CTEs', 'window functions', 'OpenAPI 3.1', 'persistent Streams', 'key rotation', 'exact phrases', 'safe highlights', 'VECTOR_REPORT.md', 'examples/iot-telemetry/', 'examples/semantic-notes/'],
    'ARCHITECTURE.md': ['CTEs', 'window functions', 'OpenAPI 3.1', 'persistent Streams', 'KeyRing', 'phrase matching', 'highlight tag', 'vector-bench.mjs', 'examples/iot-telemetry/', 'examples/semantic-notes/'],
    'docs/showcase.html': ['CTEs', 'aggregate windows', 'OpenAPI 3.1', 'RESP Streams', 'key rotation', 'BM25 Phrases &amp; Highlights', 'tab-vector', 'examples/iot-telemetry/', 'examples/semantic-notes/'],
  };
  for (const [path, fragments] of Object.entries(required)) {
    for (const fragment of fragments) assert.ok(documents[path].includes(fragment), `${path} missing ${fragment}`);
  }
});

test('API feature index and module sections stay synchronized with implementation coverage', () => {
  const api = documents['docs/API_REFERENCE.md'];
  const sections = {
    'src/query/sql-parser.mjs': ['common table expressions', 'Window calls', 'parseWindowSpecification'],
    'src/query/executor.mjs': ['WindowOperator', 'CTEs are materialized', 'CteScan'],
    'src/server/http-server.mjs': ['GET /openapi.json', "openapi: '3.1.0'", 'bearerAuth'],
    'src/server/resp-server.mjs': ['XADD', 'XLEN', 'XRANGE', 'XREVRANGE', 'XREAD', 'XDEL', 'last assigned ID'],
    'src/security/envelope-crypto.mjs': ['KeyRing', 'rewrapKey()', 'verifyKeyRotation(', 'KeyRetiredError'],
    'src/search/bm25-index.mjs': ['searchPhrase(', 'highlight(', 'getSnippet(', 'HTML-escape'],
    'benchmarks/vector-bench.mjs': ['runVectorBenchmark(', 'recallAtK(', 'VECTOR_REPORT.md'],
    'examples/iot-telemetry/telemetry-service.mjs': ['TelemetryService', 'runRollups()', 'pruneRetention()', 'evaluateAlerts()'],
    'examples/semantic-notes/notes-service.mjs': ['NotesService', 'embedText(', 'searchNotes(', 'reciprocal rank fusion'],
  };
  for (const [path, fragments] of Object.entries(sections)) {
    const section = moduleSection(api, path);
    for (const fragment of fragments) assert.ok(section.includes(fragment), `${path} missing ${fragment}`);
  }
  for (const path of ['tests/sql-cte-window.test.mjs', 'tests/http-openapi.test.mjs', 'tests/resp-streams.test.mjs', 'tests/crypto-key-rotation.test.mjs', 'tests/bm25-phrase-highlight.test.mjs', 'tests/vector-bench.test.mjs', 'tests/example-iot-telemetry.test.mjs', 'tests/example-semantic-notes.test.mjs']) {
    assert.ok(api.includes(path), `Feature index missing ${path}`);
  }
});

test('internals explains new algorithms, persistence boundaries, and benchmark methodology', () => {
  const internals = documents['docs/INTERNALS.md'];
  for (const fragment of [
    'CTE materialization and window execution', 'CteScan', 'peer groups', 'ROWS, GROUPS, and RANGE',
    'OpenAPI and RESP Stream internals', '3.1.0', 'JSON Schema 2020-12', 'unsigned 64-bit components',
    'Key rotation and DEK rewrapping', 'aegis-db/dek-wrap/v1', 'byte-for-byte unchanged',
    'BM25 phrase positions and safe highlights', 'firstPosition + termPosition - basePosition', 'Unicode code points',
    'Vector benchmark methodology', 'Recall@10', '3,000 vectors', '../benchmarks/VECTOR_REPORT.md',
    'Runnable example data flows', '../examples/iot-telemetry/README.md', '../examples/semantic-notes/README.md',
  ]) assert.ok(internals.includes(fragment), `INTERNALS missing ${fragment}`);
});

test('README links and verification commands resolve for reports and all three examples', async () => {
  const readme = documents['README.md'];
  for (const path of [
    'benchmarks/VECTOR_REPORT.md',
    'examples/game-backend/README.md',
    'examples/iot-telemetry/README.md',
    'examples/semantic-notes/README.md',
    'tests/docs-showcase.test.mjs',
    'tests/vector-bench.test.mjs',
  ]) {
    assert.ok(readme.includes(path), `README missing ${path}`);
    assert.ok((await fs.stat(join(projectRoot, path))).isFile(), path);
  }
  for (const command of ['node benchmarks/vector-bench.mjs --quick', 'node benchmarks/vector-bench.mjs --full', 'tests/example-iot-telemetry.test.mjs', 'tests/example-semantic-notes.test.mjs']) {
    assert.ok(readme.includes(command), `README missing ${command}`);
  }
});

test('showcase reproduces every checked-in vector measurement and snapshot result', () => {
  const report = vectorReport;
  const showcase = documents['docs/showcase.html'];
  const rows = [...report.matchAll(/^\| (8|32|128)D \| (cosine|l2|dot) \| 350 \| 32 \| ([\d.]+) \| ([\d.]+) \| ([\d.]+) \| ([\d.]+)× \| 1 \|$/gmu)];
  assert.equal(rows.length, 9);
  for (const [, dimension, metric, build, hnswQps, exactQps, speedup] of rows) {
    const row = showcase.match(new RegExp(`<tr data-vector-scenario="${dimension}-${metric}">([^\\n]+)</tr>`, 'u'));
    assert.ok(row, `Missing ${dimension}D ${metric} vector row`);
    const cells = [...row[1].matchAll(/<td(?: class="num")?>([^<]+)<\/td>/gu)].map((cell) => cell[1]);
    assert.deepEqual(cells.slice(0, 7), [dimension + 'D', metric, build, measurement(hnswQps), measurement(exactQps), speedup + '×', '1']);
    const latency = report.match(new RegExp(`^\\| ${dimension}D \\| ${metric} \\| HNSW \\| [\\d.]+ \\| [\\d.]+ \\| ([\\d.]+) \\|`, 'mu'));
    assert.ok(latency, `Missing ${dimension}D ${metric} latency row`);
    assert.equal(cells[7], latency[1]);
    const snapshot = report.match(new RegExp(`^\\| ${dimension}D \\| ${metric} \\| \\d+ \\| [\\d.]+ \\| [\\d.]+ \\| yes \\|$`, 'mu'));
    assert.ok(snapshot, `Missing ${dimension}D ${metric} snapshot row`);
    assert.equal(cells[8], 'yes');
  }
});

test('showcase is one offline HTML file with inline CSS/JS and no runtime loads', () => {
  const html = documents['docs/showcase.html'];
  assert.match(html, /^<!doctype html>/u);
  assert.equal((html.match(/<style>/gu) ?? []).length, 1);
  assert.equal((html.match(/<script>/gu) ?? []).length, 1);
  assert.doesNotMatch(html, /<(?:script|link|img|iframe|source|video|audio)\b[^>]*(?:src|href)\s*=/iu);
  assert.doesNotMatch(html, /@import|\bfetch\s*\(|\bimport\s*\(|new\s+(?:WebSocket|EventSource)|(?:src|href)\s*=\s*["']\s*(?:https?:)?\/\//iu);
  assert.doesNotMatch(html, /url\s*\(\s*["']?(?:https?:)?\/\//iu);
});

test('showcase tabs, bilingual strings, and copy controls are structurally complete', () => {
  const html = documents['docs/showcase.html'];
  const tabs = [...html.matchAll(/<button\b([^>]*class="tab(?: active)?"[^>]*)>/gu)].map((match) => match[1]);
  assert.equal(tabs.length, 5);
  assert.equal(tabs.filter((source) => htmlAttribute(source, 'aria-selected') === 'true').length, 1);
  const ids = [...html.matchAll(/\bid="([^"]+)"/gu)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'HTML IDs must be unique');
  for (const source of tabs) {
    const tab = htmlAttribute(source, 'data-tab');
    const id = htmlAttribute(source, 'id');
    assert.equal(htmlAttribute(source, 'aria-controls'), `tab-${tab}`);
    assert.match(html, new RegExp(`<section class="panel(?: active)?" id="tab-${tab}" role="tabpanel" aria-labelledby="${id}" tabindex="0"(?: hidden)?>`, 'u'));
    assert.equal(htmlAttribute(source, 'type'), undefined);
    assert.equal(htmlAttribute(source, 'role'), 'tab');
  }
  for (const match of html.matchAll(/<[^>]+\bdata-en="([^"]*)"[^>]*>/gu)) {
    assert.ok((htmlAttribute(match[0], 'data-zh') ?? '').length > 0, `Missing Chinese text: ${match[0]}`);
  }
  for (const match of html.matchAll(/<button class="copy-btn" type="button" data-copy="([^"]+)">Copy<\/button><\/div>\s*<pre>([^<]+)<\/pre>/gu)) {
    assert.equal(match[1], match[2]);
  }
  assert.equal((html.match(/class="copy-btn"/gu) ?? []).length, 6);
});

test('inline script switches all bilingual text and writes copy commands', async () => {
  const html = documents['docs/showcase.html'];
  const fake = fakeDocument(html);
  const writes = [];
  const context = {
    document: fake.document,
    navigator: { clipboard: { async writeText(value) { writes.push(value); } } },
    setTimeout(callback) { callback(); },
  };
  vm.runInNewContext(/<script>([\s\S]*?)<\/script>/u.exec(html)[1], context);
  await fake.byId.get('langBtn').dispatch('click');
  assert.equal(fake.document.documentElement.lang, 'zh-CN');
  for (const element of fake.translations) assert.equal(element.textContent, element.getAttribute('data-zh'));
  const copy = fake.copies.find((element) => element.dataset.copy === 'npm test');
  assert.ok(copy);
  await copy.dispatch('click');
  assert.deepEqual(writes, ['npm test']);
  assert.equal(copy.textContent, 'Copy');
  context.navigator.clipboard.writeText = async () => { throw new Error('clipboard unavailable'); };
  await copy.dispatch('click');
  assert.equal(copy.textContent, 'npm test');
});

test('inline script activates panels and supports arrow, Home, and End keys', async () => {
  const html = documents['docs/showcase.html'];
  const fake = fakeDocument(html);
  vm.runInNewContext(/<script>([\s\S]*?)<\/script>/u.exec(html)[1], {
    document: fake.document,
    navigator: { clipboard: { async writeText() {} } },
    setTimeout(callback) { callback(); },
  });
  const vector = fake.tabs.find((element) => element.dataset.tab === 'vector');
  await vector.dispatch('click');
  assert.equal(vector.getAttribute('aria-selected'), 'true');
  assert.equal(vector.tabIndex, 0);
  assert.equal(fake.byId.get('tab-vector').hidden, false);
  assert.equal(fake.byId.get('tab-perf').hidden, true);
  let prevented = false;
  await vector.dispatch('keydown', { key: 'End', preventDefault() { prevented = true; } });
  assert.ok(prevented);
  const start = fake.tabs.find((element) => element.dataset.tab === 'start');
  assert.equal(start.getAttribute('aria-selected'), 'true');
  assert.ok(start.focused);
  await start.dispatch('keydown', { key: 'ArrowRight', preventDefault() {} });
  assert.equal(fake.tabs[0].getAttribute('aria-selected'), 'true');
  await fake.tabs[0].dispatch('keydown', { key: 'ArrowLeft', preventDefault() {} });
  assert.equal(start.getAttribute('aria-selected'), 'true');
  await start.dispatch('keydown', { key: 'Home', preventDefault() {} });
  assert.equal(fake.tabs[0].getAttribute('aria-selected'), 'true');
  assert.equal(fake.panels.filter((element) => !element.hidden).length, 1);
});

test('changed documentation contains no personal filesystem paths or embedded secrets', () => {
  const changedText = documentPaths.map((path) => documents[path]).join('\n');
  assert.doesNotMatch(changedText, /[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/]|\/(?:home|Users)\/[^/\s`"'<>]+/u);
  assert.doesNotMatch(changedText, /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u);
  assert.doesNotMatch(changedText, /\b(?:password|secret|token|api[_-]?key)\s*[:=]\s*["'][^"']{8,}["']/iu);
});
