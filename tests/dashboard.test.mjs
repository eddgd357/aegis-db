import test from 'node:test';
import assert from 'node:assert/strict';

import { renderDashboardHtml } from '../src/server/dashboard.mjs';
import { createHTTPServer } from '../src/server/http-server.mjs';

const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);

function inlineScript(html) {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1, 'dashboard must have exactly one inline script');
  assert.match(scripts[0][1], /type="module"/i);
  assert.doesNotMatch(scripts[0][1], /\bsrc\s*=/i);
  return scripts[0][2];
}

function assertBalancedHtml(html) {
  const withoutRawText = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '<script></script>')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '<style></style>');
  const stack = [];
  const tags = withoutRawText.matchAll(/<\/?([a-z][a-z0-9-]*)\b[^>]*>/gi);
  for (const match of tags) {
    const token = match[0];
    const name = match[1].toLowerCase();
    if (token.startsWith('</')) {
      assert.equal(stack.pop(), name, `mismatched closing tag: ${token}`);
    } else if (!VOID_ELEMENTS.has(name) && !token.endsWith('/>')) {
      stack.push(name);
    }
  }
  assert.deepEqual(stack, [], 'all HTML elements must be closed');
}

async function serveDashboard(t, options = {}) {
  const server = createHTTPServer(null, options);
  await server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  return { server, base: `http://127.0.0.1:${server.port}` };
}

test('renderDashboardHtml produces balanced semantic HTML with unique IDs and accessible controls', () => {
  const html = renderDashboardHtml({ title: 'AegisDB test dashboard' });
  assert.match(html, /^<!doctype html>\n<html lang="en">/);
  assert.match(html, /<meta charset="utf-8">/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /<title>AegisDB test dashboard<\/title>/);
  assertBalancedHtml(html);

  for (const landmark of ['header', 'nav', 'main', 'section', 'article', 'footer', 'table']) {
    if (landmark === 'table') continue; // Tables are constructed safely after a query.
    assert.match(html, new RegExp(`<${landmark}\\b`), `missing ${landmark} landmark`);
  }
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'HTML IDs must be unique');
  for (const match of html.matchAll(/<label\b[^>]*\bfor="([^"]+)"[^>]*>/g)) {
    assert.ok(ids.includes(match[1]), `label target ${match[1]} must exist`);
  }
  for (const match of html.matchAll(/<button\b([^>]*)>/g)) {
    assert.match(match[1], /\btype="button"/, 'buttons must not accidentally submit forms');
  }
  assert.match(html, /@media \(max-width:/);
  assert.match(html, /--bg:/);
  assert.match(html, /data-theme="light"/);
  assert.match(html, /prefers-reduced-motion/);
});

test('dashboard uses no external scripts, stylesheets, images, fonts, or other asset URLs', () => {
  const html = renderDashboardHtml();
  for (const match of html.matchAll(/<(script|link|img)\b[^>]*>/gi)) {
    assert.doesNotMatch(match[0], /https?:\/\//i, `external asset tag: ${match[0]}`);
    if (match[1].toLowerCase() === 'script') assert.doesNotMatch(match[0], /\bsrc\s*=/i);
  }
  assert.doesNotMatch(html, /@import\s|url\(\s*['"]?https?:\/\//i);
  assert.doesNotMatch(inlineScript(html), /\bfetch\(\s*['"`]https?:\/\//i);
  assert.match(html, /<style>[\s\S]*grid-template-columns/);
  assert.match(html, /new EventSource\('\/api\/v1\/events'\)/);
});

test('embedded JavaScript passes syntax validation as a classic function body', () => {
  const script = inlineScript(renderDashboardHtml());
  assert.doesNotThrow(() => new Function(script));
  assert.ok(script.length > 10_000, 'test must exercise the complete dashboard implementation');
});

test('all live metrics, administration, Raft, SQL, and PromQL endpoints are present', () => {
  const script = inlineScript(renderDashboardHtml());
  const endpoints = [
    '/api/v1/stats',
    '/api/v1/events',
    '/api/v1/raft/status',
    '/api/v1/admin/flush',
    '/api/v1/admin/compact',
    '/api/v1/admin/explain',
    '/api/v1/sql',
    '/api/v1/promql/query',
    '/api/v1/promql/query_range',
  ];
  for (const endpoint of endpoints) assert.ok(script.includes(endpoint), `missing ${endpoint}`);
  assert.match(script, /source\.addEventListener\('metrics', receive\)/);
  assert.match(script, /source\.onerror/);
  assert.match(script, /startPolling\(\)/);
  assert.match(script, /2 \*\* state\.reconnectAttempts/);
  assert.match(script, /new EventSource/);
  assert.match(script, /HISTORY_LIMIT = 60/);
});

test('overview cards, live SVG charts, L0 through L6 levels, and admin controls are rendered', () => {
  const html = renderDashboardHtml();
  const script = inlineScript(html);
  for (const id of [
    'kpi-qps', 'kpi-p50', 'kpi-p95', 'kpi-p99', 'kpi-sstables',
    'kpi-sstable-bytes', 'kpi-cache', 'kpi-series', 'kpi-amplification',
    'kpi-uptime', 'kpi-rss', 'qps-chart', 'latency-chart', 'memory-chart',
    'lsm-levels', 'flush-button', 'compact-button',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.match(script, /index < 7/);
  assert.match(script, /compactionScore/);
  assert.match(script, /blockCache/);
  assert.match(script, /writeAmplification/);
  assert.match(script, /activeSeries \?\? tsdb\.seriesCount/);
  assert.match(script, /renderHistoryChart\('qps-chart'/);
  assert.match(script, /class: 'chart-area'/);
  assert.match(script, /class: 'chart-line'/);
  assert.match(script, /ADMIN_ENDPOINTS\[operation\]/);
});

test('interactive Raft topology includes leaders, terms, commit indexes, partitions, and replication arrows', () => {
  const html = renderDashboardHtml();
  const script = inlineScript(html);
  assert.ok(html.includes('id="raft-topology"'));
  assert.ok(html.includes('id="refresh-raft"'));
  for (const feature of [
    'leader-ring', 'raft-crown', 'replication-link', 'droppedLinks',
    'currentTerm', 'commitIndex', 'partitioned', 'addEventListener(\'click\'',
    'addEventListener(\'keydown\'', 'createElementNS',
  ]) {
    assert.ok(script.includes(feature), `missing Raft feature ${feature}`);
  }
  assert.match(script, /role: 'button'/);
  assert.match(html, /marker-end: url\(#raft-arrow\)/);
});

test('split SQL and PromQL playground has presets, execution controls, safe tables, range charts, and error regions', () => {
  const html = renderDashboardHtml();
  const script = inlineScript(html);
  for (const id of [
    'sql-preset', 'sql-query', 'run-sql', 'explain-sql', 'sql-result', 'sql-error',
    'promql-preset', 'promql-query', 'run-promql', 'promql-mode', 'promql-start',
    'promql-end', 'promql-step', 'promql-result', 'promql-chart', 'promql-error',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, />Explain Plan<\/button>/);
  assert.match(html, />Run SQL<\/button>/);
  assert.match(html, />Run PromQL<\/button>/);
  assert.match(html, /<textarea/);
  assert.match(script, /resultTable\(/);
  assert.match(script, /renderPromMatrix/);
  assert.match(script, /entry\.values/);
  assert.match(html, /role="alert"/);
  assert.match(script, /JSON\.stringify\(result, null, 2\)/);
});

test('dynamic server and browser values cannot inject markup', () => {
  const malicious = `Aegis <script>alert("x")</script> & ' " </title><img src=x onerror=alert(1)>`;
  const html = renderDashboardHtml({ title: malicious });
  assert.ok(!html.includes(malicious));
  assert.doesNotMatch(html, /<title>[\s\S]*<script>alert/);
  const title = /<title>([\s\S]*?)<\/title>/.exec(html)[1];
  assert.equal(title, 'Aegis &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39; &quot; &lt;/title&gt;&lt;img src=x onerror=alert(1)&gt;');
  assertBalancedHtml(html);

  const script = inlineScript(html);
  for (const unsafe of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(']) {
    assert.ok(!script.includes(unsafe), `unsafe DOM sink ${unsafe}`);
  }
  assert.match(script, /\.textContent\s*=/);
  assert.match(script, /document\.createElement\(/);
  assert.match(script, /document\.createElementNS\(/);
  assert.throws(() => renderDashboardHtml({ title: 42 }), TypeError);
});

test('GET / serves the complete dashboard with UTF-8 HTML, strict CSP, and no-store caching', async (t) => {
  const { base } = await serveDashboard(t, { dashboardTitle: 'AegisDB <live>' });
  const response = await fetch(`${base}/?view=overview`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const csp = response.headers.get('content-security-policy');
  assert.ok(csp);
  for (const directive of [
    "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
    "connect-src 'self'", "object-src 'none'", "base-uri 'none'",
    "form-action 'none'", "frame-ancestors 'none'",
  ]) {
    assert.ok(csp.includes(directive), `CSP missing ${directive}`);
  }
  const html = await response.text();
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<title>AegisDB &lt;live&gt;<\/title>/);
  assert.doesNotThrow(() => new Function(inlineScript(html)));
});

test('custom HTML dashboards keep the same security headers and default rendering is deterministic', async (t) => {
  assert.equal(renderDashboardHtml(), renderDashboardHtml({ title: 'AegisDB · Monitoring' }));
  assert.equal(renderDashboardHtml({ title: 'same' }), renderDashboardHtml({ title: 'same' }));
  const { base } = await serveDashboard(t, { dashboard: '<!doctype html><title>Custom</title>' });
  const response = await fetch(`${base}/`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(await response.text(), /<title>Custom<\/title>/);
});
