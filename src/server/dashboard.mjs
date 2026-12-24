// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
const DEFAULT_TITLE = 'AegisDB · Monitoring';

/** @param {unknown} value @returns {string} */
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

const DASHBOARD_STYLES = String.raw`
:root {
  color-scheme: dark;
  --bg: #080d14;
  --surface: #101823;
  --surface-raised: #162130;
  --surface-hover: #1c2a3b;
  --border: #26364a;
  --text: #e6edf6;
  --muted: #91a3b8;
  --accent: #55d6be;
  --accent-strong: #20bfa5;
  --blue: #65a9ff;
  --violet: #b69cff;
  --warning: #f5bd61;
  --danger: #ff7587;
  --success: #65dc9a;
  --chart-grid: #26364a;
  --shadow: 0 14px 40px rgb(0 0 0 / 24%);
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-synthesis: none;
}
:root[data-theme="light"] {
  color-scheme: light;
  --bg: #f2f6fa;
  --surface: #ffffff;
  --surface-raised: #f6f9fc;
  --surface-hover: #eaf1f7;
  --border: #d6e0ea;
  --text: #152235;
  --muted: #5a6e84;
  --accent: #087f70;
  --accent-strong: #086d61;
  --blue: #176fc1;
  --violet: #7451bf;
  --warning: #9a5d00;
  --danger: #bd2842;
  --success: #187b49;
  --chart-grid: #dce5ee;
  --shadow: 0 12px 32px rgb(38 54 74 / 10%);
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  min-width: 320px;
  background: var(--bg);
  color: var(--text);
  font-size: 14px;
  line-height: 1.5;
}
button, input, select, textarea { font: inherit; }
button, select, input, textarea {
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface-raised);
  color: var(--text);
}
button {
  min-height: 36px;
  padding: 7px 13px;
  cursor: pointer;
  font-weight: 650;
  transition: background 120ms ease, border-color 120ms ease, transform 120ms ease;
}
button:hover:not(:disabled) { background: var(--surface-hover); border-color: var(--accent); }
button:active:not(:disabled) { transform: translateY(1px); }
button:disabled { cursor: wait; opacity: .55; }
button.primary { background: var(--accent-strong); border-color: var(--accent-strong); color: #04120f; }
button.danger:hover { border-color: var(--danger); }
button:focus-visible, a:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, [tabindex]:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
}
a { color: inherit; }
.skip-link { position: fixed; left: 12px; top: -80px; z-index: 20; padding: 10px; background: var(--surface); }
.skip-link:focus { top: 12px; }
.topbar {
  position: sticky;
  top: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  gap: 22px;
  min-height: 68px;
  padding: 10px clamp(16px, 3vw, 42px);
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg) 92%, transparent);
  backdrop-filter: blur(16px);
}
.brand { display: flex; align-items: center; gap: 10px; white-space: nowrap; }
.brand-mark { width: 31px; height: 31px; color: var(--accent); }
.brand strong { display: block; letter-spacing: .04em; font-size: 16px; }
.brand small { display: block; color: var(--muted); font-size: 10px; letter-spacing: .14em; text-transform: uppercase; }
.main-nav { display: flex; align-items: center; gap: 4px; margin-right: auto; }
.main-nav a { padding: 7px 10px; border-radius: 6px; color: var(--muted); text-decoration: none; font-size: 13px; }
.main-nav a:hover { color: var(--text); background: var(--surface-raised); }
.top-actions { display: flex; align-items: center; gap: 8px; }
.connection { display: inline-flex; align-items: center; gap: 7px; color: var(--muted); font-size: 12px; white-space: nowrap; }
.connection::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--warning); }
.connection.live::before { background: var(--success); box-shadow: 0 0 10px var(--success); }
.connection.offline::before { background: var(--danger); }
main { width: min(1600px, 100%); margin: 0 auto; padding: 28px clamp(14px, 3vw, 42px) 44px; }
.page-heading { display: flex; align-items: end; justify-content: space-between; gap: 16px; margin-bottom: 22px; }
.page-heading h1 { margin: 0; font-size: clamp(24px, 3vw, 34px); letter-spacing: -.035em; }
.page-heading p { margin: 4px 0 0; color: var(--muted); }
#last-updated { color: var(--muted); font-size: 12px; white-space: nowrap; }
.dashboard-section { margin-top: 28px; scroll-margin-top: 86px; }
.section-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
.section-heading h2 { margin: 0; font-size: 17px; letter-spacing: -.01em; }
.section-heading p { margin: 2px 0 0; color: var(--muted); font-size: 12px; }
.button-row { display: flex; flex-wrap: wrap; gap: 8px; }
.kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }
.kpi-card {
  min-width: 0;
  margin: 0;
  padding: 17px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: linear-gradient(145deg, var(--surface-raised), var(--surface));
  box-shadow: var(--shadow);
}
.kpi-card dt { color: var(--muted); font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
.kpi-card dd { margin: 8px 0 0; font-size: clamp(22px, 2.4vw, 30px); font-weight: 720; line-height: 1.15; letter-spacing: -.04em; font-variant-numeric: tabular-nums; }
.kpi-card .kpi-detail { margin-top: 7px; color: var(--muted); font-size: 11px; font-weight: 450; letter-spacing: 0; text-transform: none; }
.chart-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.panel {
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: var(--surface);
  box-shadow: var(--shadow);
  overflow: hidden;
}
.panel-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 17px; border-bottom: 1px solid var(--border); }
.panel-header h3 { margin: 0; font-size: 13px; }
.panel-header span { color: var(--muted); font-size: 11px; }
.panel-body { padding: 16px 17px; }
.chart { display: block; width: 100%; height: 190px; overflow: visible; }
.chart-grid-line { stroke: var(--chart-grid); stroke-width: 1; vector-effect: non-scaling-stroke; }
.chart-axis-label { fill: var(--muted); font-size: 10px; font-variant-numeric: tabular-nums; }
.chart-line { fill: none; stroke: var(--accent); stroke-width: 2; vector-effect: non-scaling-stroke; stroke-linejoin: round; stroke-linecap: round; }
.chart-area { fill: var(--accent); opacity: .12; }
.chart-empty { fill: var(--muted); font-size: 13px; text-anchor: middle; }
.split-panels { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(360px, .85fr); gap: 14px; }
.level-list { display: grid; gap: 10px; }
.level-row { padding: 10px 12px; border-radius: 8px; background: var(--surface-raised); }
.level-summary { display: grid; grid-template-columns: 45px 1fr auto; align-items: center; gap: 10px; }
.level-name { font-weight: 750; font-variant-numeric: tabular-nums; }
.level-metrics { color: var(--muted); font-size: 12px; }
.level-score { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
.level-score.hot { color: var(--warning); }
.meter { height: 7px; margin-top: 8px; overflow: hidden; border-radius: 10px; background: var(--border); }
.meter-fill { height: 100%; min-width: 0; border-radius: inherit; background: linear-gradient(90deg, var(--accent-strong), var(--blue)); transition: width 250ms ease; }
.score-meter { height: 3px; margin-top: 5px; }
.score-meter .meter-fill { background: var(--accent); }
.score-meter .meter-fill.hot { background: var(--warning); }
.status-text { min-height: 20px; margin: 10px 0 0; color: var(--muted); font-size: 12px; }
.status-text.error, .query-error { color: var(--danger); }
.topology-wrap { position: relative; }
#raft-topology { display: block; width: 100%; min-height: 360px; }
.raft-node { cursor: pointer; }
.raft-node circle.node-disc { fill: var(--surface-raised); stroke: var(--blue); stroke-width: 2; }
.raft-node.leader circle.node-disc { stroke: var(--warning); }
.raft-node.leader .leader-ring { fill: none; stroke: var(--warning); stroke-width: 1.5; stroke-dasharray: 3 4; }
.raft-node.partitioned circle.node-disc { stroke: var(--danger); stroke-dasharray: 4 3; }
.raft-node.down { opacity: .5; }
.raft-node.selected circle.node-disc { stroke: var(--accent); stroke-width: 4; }
.raft-node text { fill: var(--text); text-anchor: middle; pointer-events: none; }
.raft-node .node-id { font-size: 13px; font-weight: 750; }
.raft-node .node-meta { fill: var(--muted); font-size: 10px; }
.raft-crown { fill: var(--warning); }
.replication-link { stroke: var(--accent); stroke-width: 1.7; opacity: .75; marker-end: url(#raft-arrow); }
.replication-link.blocked { stroke: var(--danger); stroke-dasharray: 5 4; marker-end: url(#raft-arrow-blocked); }
#raft-arrow path { fill: var(--accent); }
#raft-arrow-blocked path { fill: var(--danger); }
.raft-detail { max-height: 116px; margin: 0; overflow: auto; color: var(--muted); white-space: pre-wrap; word-break: break-word; font: 11px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace; }
.playground { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.editor-controls { display: grid; grid-template-columns: 1fr auto; gap: 8px; margin-bottom: 10px; }
.editor-controls select { min-width: 0; padding: 7px; }
textarea {
  display: block;
  width: 100%;
  min-height: 126px;
  resize: vertical;
  padding: 12px;
  tab-size: 2;
  font: 12px/1.6 ui-monospace, SFMono-Regular, Consolas, monospace;
}
.query-mode { display: flex; align-items: center; gap: 9px; margin: 10px 0; color: var(--muted); font-size: 11px; }
.query-mode select { padding: 6px 9px; }
.range-controls { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin: 10px 0; }
.range-controls label { color: var(--muted); font-size: 10px; }
.range-controls input, .range-controls select { display: block; width: 100%; margin-top: 4px; padding: 6px; font-size: 11px; }
.query-error { min-height: 22px; margin: 8px 0; font-size: 12px; white-space: pre-wrap; }
.result-region { min-height: 90px; max-height: 360px; overflow: auto; border-top: 1px solid var(--border); }
.result-table { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
.result-table th, .result-table td { padding: 8px 10px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
.result-table th { position: sticky; top: 0; background: var(--surface-raised); color: var(--muted); font-size: 10px; letter-spacing: .05em; text-transform: uppercase; }
.result-table td { max-width: 320px; overflow-wrap: anywhere; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
.result-table .null { color: var(--muted); font-style: italic; }
.result-pre { margin: 0; padding: 12px; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--muted); font: 12px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace; }
#promql-chart { height: 260px; }
.series-legend { display: flex; flex-wrap: wrap; gap: 6px 14px; padding: 0 17px 14px; color: var(--muted); font-size: 10px; }
.legend-item { display: inline-flex; align-items: center; gap: 5px; }
.legend-swatch { width: 12px; height: 3px; border-radius: 4px; }
.empty-state { margin: 0; padding: 24px 10px; color: var(--muted); text-align: center; }
footer { display: flex; justify-content: space-between; gap: 16px; padding: 20px clamp(16px, 3vw, 42px); border-top: 1px solid var(--border); color: var(--muted); font-size: 11px; }
@media (max-width: 1100px) {
  .main-nav { display: none; }
  .top-actions { margin-left: auto; }
  .chart-grid { grid-template-columns: 1fr 1fr; }
  .chart-grid .panel:last-child { grid-column: 1 / -1; }
  .split-panels, .playground { grid-template-columns: 1fr; }
}
@media (max-width: 680px) {
  .topbar { gap: 10px; padding-inline: 12px; }
  .brand small, .connection, #refresh-button { display: none; }
  .brand strong { font-size: 14px; }
  .top-actions { gap: 5px; }
  .top-actions button { padding-inline: 9px; font-size: 12px; }
  main { padding-top: 20px; }
  .page-heading { align-items: start; flex-direction: column; }
  .chart-grid { grid-template-columns: 1fr; }
  .chart-grid .panel:last-child { grid-column: auto; }
  .level-summary { grid-template-columns: 36px 1fr; }
  .level-score { grid-column: 2; }
  .range-controls { grid-template-columns: 1fr; }
  footer { flex-direction: column; }
}
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  *, *::before, *::after { transition: none !important; }
}
`;

const DASHBOARD_SCRIPT = String.raw`
'use strict';

const SVG_NS = 'http://www.w3.org/2000/svg';
const HISTORY_LIMIT = 60;
const CHART_COLORS = ['#55d6be', '#65a9ff', '#b69cff', '#f5bd61', '#ff7587', '#65dc9a'];
const ADMIN_ENDPOINTS = Object.freeze({
  flush: '/api/v1/admin/flush',
  compact: '/api/v1/admin/compact',
});
const state = {
  snapshot: null,
  previousRequests: null,
  previousSampleTime: null,
  qps: 0,
  history: { qps: [], p95: [], rss: [] },
  source: null,
  reconnectTimer: null,
  pollTimer: null,
  reconnectAttempts: 0,
  polling: false,
  paused: false,
  selectedNode: null,
};

/** @param {string} id @returns {HTMLElement} */
function byId(id) { return document.getElementById(id); }

/** @param {string} tag @param {string} [className] @param {unknown} [text] @returns {HTMLElement} */
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

/** @param {string} tag @param {Record<string, string|number>} [attributes] @param {unknown} [text] @returns {SVGElement} */
function svgElement(tag, attributes = {}, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  if (text !== undefined) node.textContent = String(text);
  return node;
}

/** @param {unknown} value @param {number} [fallback] @returns {number} */
function finite(value, fallback = 0) {
  const converted = Number(value);
  return Number.isFinite(converted) ? converted : fallback;
}

/** @param {unknown} value @param {number} [digits] @returns {string} */
function formatNumber(value, digits = 2) {
  const number = finite(value);
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: digits }).format(number);
}

/** @param {unknown} value @returns {string} */
function formatBytes(value) {
  let bytes = Math.max(0, finite(value));
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit += 1; }
  return formatNumber(bytes, unit === 0 ? 0 : 1) + ' ' + units[unit];
}

/** @param {unknown} value @returns {string} */
function formatDuration(value) {
  let seconds = Math.max(0, Math.floor(finite(value)));
  const days = Math.floor(seconds / 86400);
  seconds %= 86400;
  const hours = Math.floor(seconds / 3600);
  seconds %= 3600;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  const clock = [hours, minutes, remainder].map((part) => String(part).padStart(2, '0')).join(':');
  return days > 0 ? days + 'd ' + clock : clock;
}

/** @param {string} id @param {unknown} value @returns {void} */
function updateText(id, value) { byId(id).textContent = String(value); }

/** @param {string} message @param {'live'|'offline'|'waiting'} kind @returns {void} */
function setConnection(message, kind) {
  const status = byId('connection-status');
  status.textContent = message;
  status.className = 'connection ' + kind;
}

/** @param {string} id @param {unknown} message @param {boolean} [isError] @returns {void} */
function setNotice(id, message, isError = false) {
  const target = byId(id);
  target.textContent = message === null || message === undefined ? '' : String(message);
  target.classList.toggle('error', isError);
}

/** @param {string} path @param {RequestInit & { body?: unknown }} [options] @returns {Promise<any>} */
async function api(path, options = {}) {
  const { body, headers, ...init } = options;
  const request = { ...init, headers: { Accept: 'application/json', ...(headers || {}) } };
  if (body !== undefined) {
    request.headers['Content-Type'] = 'application/json';
    request.body = JSON.stringify(body);
  }
  const response = await fetch(path, request);
  const text = await response.text();
  let payload = null;
  if (text.length > 0) {
    try { payload = JSON.parse(text); }
    catch { payload = { error: text }; }
  }
  if (!response.ok) {
    const detail = payload && payload.error ? payload.error : 'HTTP ' + response.status;
    const location = payload && payload.line ? ' (line ' + payload.line + ', column ' + payload.col + ')' : '';
    throw new Error(detail + location);
  }
  return payload;
}

/** @param {HTMLButtonElement} button @param {() => Promise<void>} action @returns {Promise<void>} */
async function busy(button, action) {
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try { await action(); }
  finally { button.disabled = false; button.removeAttribute('aria-busy'); }
}

/** @param {SVGElement} svg @param {string} description @returns {void} */
function svgTitle(svg, description) {
  const title = svgElement('title', {}, description);
  const accessibleDescription = svgElement('desc', {}, description);
  svg.append(title, accessibleDescription);
}

/** @param {string} id @param {number[]} values @param {{ area?: boolean, color?: string, formatter?: (value: number) => string, label: string }} options @returns {void} */
function renderHistoryChart(id, values, options) {
  const svg = byId(id);
  svg.replaceChildren();
  svg.setAttribute('viewBox', '0 0 640 190');
  svgTitle(svg, options.label);
  if (values.length === 0) {
    svg.append(svgElement('text', { x: 320, y: 95, class: 'chart-empty' }, 'Waiting for live samples'));
    return;
  }
  const left = 55;
  const right = 625;
  const top = 12;
  const bottom = 154;
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const padding = maximum === minimum ? Math.max(1, Math.abs(maximum) * .1) : (maximum - minimum) * .12;
  const low = Math.max(0, minimum - padding);
  const high = maximum + padding;
  const range = Math.max(Number.EPSILON, high - low);
  const x = (index) => left + (right - left) * index / Math.max(1, HISTORY_LIMIT - 1);
  const offset = HISTORY_LIMIT - values.length;
  const y = (value) => bottom - (bottom - top) * (value - low) / range;
  const formatter = options.formatter || ((value) => formatNumber(value));
  for (let index = 0; index <= 4; index += 1) {
    const lineY = top + (bottom - top) * index / 4;
    const value = high - range * index / 4;
    svg.append(svgElement('line', { x1: left, y1: lineY, x2: right, y2: lineY, class: 'chart-grid-line' }));
    svg.append(svgElement('text', { x: left - 8, y: lineY + 3, 'text-anchor': 'end', class: 'chart-axis-label' }, formatter(value)));
  }
  const points = values.map((value, index) => [x(index + offset), y(value)]);
  const path = points.map((point, index) => (index === 0 ? 'M' : 'L') + point[0].toFixed(2) + ' ' + point[1].toFixed(2)).join(' ');
  if (options.area && points.length > 0) {
    const area = path + ' L' + points.at(-1)[0].toFixed(2) + ' ' + bottom + ' L' + points[0][0].toFixed(2) + ' ' + bottom + ' Z';
    svg.append(svgElement('path', { d: area, class: 'chart-area' }));
  }
  svg.append(svgElement('path', { d: path, class: 'chart-line', style: options.color ? 'stroke:' + options.color : '' }));
  const last = points.at(-1);
  if (last) svg.append(svgElement('circle', { cx: last[0], cy: last[1], r: 3.5, fill: options.color || 'var(--accent)' }));
  svg.append(svgElement('text', { x: left, y: 178, class: 'chart-axis-label' }, values.length + ' samples · latest ' + formatter(values.at(-1))));
}

/** @param {any} snapshot @returns {void} */
function renderOverview(snapshot) {
  const http = snapshot.http || {};
  const latency = http.latencyMs || {};
  const lsm = snapshot.lsm || {};
  const levels = lsm.levels || (lsm.sstables && lsm.sstables.levels) || [];
  const tables = lsm.sstables || {};
  const fileCount = finite(tables.fileCount, levels.reduce((total, level) => total + finite(level.fileCount), 0));
  const bytes = finite(tables.bytes, levels.reduce((total, level) => total + finite(level.bytes), 0));
  const cache = lsm.blockCache || {};
  const lookups = finite(cache.hits) + finite(cache.misses);
  const hitRate = lookups === 0 ? 0 : finite(cache.hits) * 100 / lookups;
  const tsdb = snapshot.tsdb || {};
  const process = snapshot.process || {};
  const memory = process.memory || {};
  updateText('kpi-qps', formatNumber(state.qps));
  updateText('kpi-p50', formatNumber(latency.p50) + ' ms');
  updateText('kpi-p95', formatNumber(latency.p95) + ' ms');
  updateText('kpi-p99', formatNumber(latency.p99) + ' ms');
  updateText('kpi-sstables', formatNumber(fileCount, 0));
  updateText('kpi-sstable-bytes', formatBytes(bytes) + ' across L0–L6');
  updateText('kpi-cache', formatNumber(hitRate, 1) + '%');
  updateText('kpi-cache-detail', formatNumber(cache.hits, 0) + ' hits · ' + formatNumber(cache.misses, 0) + ' misses');
  updateText('kpi-series', formatNumber(tsdb.activeSeries ?? tsdb.seriesCount, 0));
  updateText('kpi-samples', formatNumber(tsdb.numSamples, 0) + ' samples retained');
  updateText('kpi-amplification', formatNumber(lsm.writeAmplification ?? (lsm.compaction && lsm.compaction.writeAmplification)) + '×');
  updateText('kpi-uptime', formatDuration(process.uptimeSeconds));
  updateText('kpi-rss', formatBytes(memory.rssBytes) + ' RSS');
  updateText('http-total', formatNumber(http.requestsTotal, 0) + ' requests');
  updateText('chart-qps-latest', formatNumber(state.qps) + ' req/s');
  updateText('chart-latency-latest', formatNumber(latency.p95) + ' ms');
  updateText('chart-memory-latest', formatBytes(memory.rssBytes));
}

/** @param {any} lsm @returns {void} */
function renderLevels(lsm) {
  const levels = lsm && (lsm.levels || (lsm.sstables && lsm.sstables.levels)) || [];
  const scores = lsm && lsm.compaction && (lsm.compaction.scores || lsm.compaction.compactionScores) || [];
  const byLevel = new Map(levels.map((level) => [finite(level.level), level]));
  const maximumBytes = Math.max(1, ...levels.map((level) => finite(level.bytes)));
  const container = byId('lsm-levels');
  const rows = [];
  for (let index = 0; index < 7; index += 1) {
    const level = byLevel.get(index) || { level: index, fileCount: 0, bytes: 0 };
    const bytes = finite(level.bytes);
    const score = finite(level.compactionScore ?? level.score ?? scores[index]);
    const row = element('article', 'level-row');
    row.setAttribute('aria-label', 'Level ' + index + ': ' + finite(level.fileCount) + ' files, ' + formatBytes(bytes) + ', compaction score ' + formatNumber(score));
    const summary = element('div', 'level-summary');
    summary.append(element('span', 'level-name', 'L' + index));
    summary.append(element('span', 'level-metrics', formatNumber(level.fileCount, 0) + ' SSTables · ' + formatBytes(bytes)));
    summary.append(element('span', 'level-score' + (score >= 1 ? ' hot' : ''), 'score ' + formatNumber(score)));
    const meter = element('div', 'meter');
    meter.setAttribute('role', 'meter');
    meter.setAttribute('aria-label', 'L' + index + ' relative byte size');
    meter.setAttribute('aria-valuemin', '0');
    meter.setAttribute('aria-valuemax', String(maximumBytes));
    meter.setAttribute('aria-valuenow', String(bytes));
    const fill = element('div', 'meter-fill');
    fill.style.width = (bytes === 0 ? 0 : Math.max(2, bytes * 100 / maximumBytes)) + '%';
    meter.append(fill);
    const scoreMeter = element('div', 'meter score-meter');
    scoreMeter.setAttribute('aria-hidden', 'true');
    const scoreFill = element('div', 'meter-fill' + (score >= 1 ? ' hot' : ''));
    scoreFill.style.width = Math.min(100, Math.max(0, score * 100)) + '%';
    scoreMeter.append(scoreFill);
    row.append(summary, meter, scoreMeter);
    rows.push(row);
  }
  container.replaceChildren(...rows);
}

/** @param {any} node @returns {boolean} */
function isLeader(node) {
  const role = String(node.role || node.state || '').toLowerCase();
  return role === 'leader' || node.leader === true;
}

/** @param {string} link @returns {string[]} */
function parseDroppedLink(link) {
  return String(link).replaceAll('"', '').split('->');
}

/** @param {any} raft @returns {void} */
function renderRaft(raft) {
  const svg = byId('raft-topology');
  svg.replaceChildren();
  const rawNodes = raft && Array.isArray(raft.nodes) ? raft.nodes : [];
  const nodes = rawNodes.map((node, index) => typeof node === 'object' && node !== null
    ? { ...node, id: String(node.id ?? node.nodeId ?? node.name ?? 'node-' + (index + 1)) }
    : { id: String(node), role: 'follower', running: true });
  svgTitle(svg, 'Interactive Raft cluster topology');
  if (!raft || nodes.length === 0) {
    svg.append(svgElement('text', { x: 400, y: 170, class: 'chart-empty' }, raft ? 'No Raft nodes reported' : 'No Raft cluster attached'));
    byId('raft-detail').textContent = 'Topology updates automatically when Raft metrics are available.';
    updateText('raft-summary', raft ? '0 nodes' : 'Not configured');
    return;
  }
  const leaderFromField = raft.leaderId ?? raft.leader ?? (raft.shards && raft.shards[0] && raft.shards[0].leaderId);
  const leaderNode = nodes.find(isLeader) || nodes.find((node) => String(node.id) === String(leaderFromField));
  const leaderId = leaderNode ? leaderNode.id : leaderFromField === undefined ? null : String(leaderFromField);
  const dropped = new Set((raft.network && raft.network.droppedLinks || raft.droppedLinks || []).map(parseDroppedLink).map((pair) => pair.join('->')));
  const isDropped = (from, to) => dropped.has(from + '->' + to) || dropped.has(to + '->' + from);
  const width = 800;
  const height = 350;
  const radiusX = nodes.length === 1 ? 0 : Math.min(285, 120 + nodes.length * 22);
  const radiusY = nodes.length === 1 ? 0 : 112;
  const positions = new Map(nodes.map((node, index) => {
    const angle = -Math.PI / 2 + index * Math.PI * 2 / nodes.length;
    return [node.id, { x: width / 2 + radiusX * Math.cos(angle), y: height / 2 + radiusY * Math.sin(angle) }];
  }));
  const defs = svgElement('defs');
  for (const [id, className] of [['raft-arrow', ''], ['raft-arrow-blocked', '']]) {
    const marker = svgElement('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' });
    marker.append(svgElement('path', { d: 'M 0 0 L 10 5 L 0 10 z', class: className }));
    defs.append(marker);
  }
  svg.append(defs);
  if (leaderId && positions.has(leaderId)) {
    const origin = positions.get(leaderId);
    for (const node of nodes) {
      if (node.id === leaderId || !positions.has(node.id)) continue;
      const target = positions.get(node.id);
      const dx = target.x - origin.x;
      const dy = target.y - origin.y;
      const length = Math.max(1, Math.hypot(dx, dy));
      const blocked = isDropped(leaderId, node.id);
      svg.append(svgElement('line', {
        x1: origin.x + dx * 47 / length,
        y1: origin.y + dy * 47 / length,
        x2: target.x - dx * 51 / length,
        y2: target.y - dy * 51 / length,
        class: 'replication-link' + (blocked ? ' blocked' : ''),
      }));
    }
  }
  const partitioned = (node) => node.partitioned === true || node.partition === true
    || nodes.length > 1 && nodes.filter((peer) => peer.id !== node.id).every((peer) => isDropped(node.id, peer.id));
  for (const node of nodes) {
    const position = positions.get(node.id);
    const leader = node.id === leaderId;
    const running = node.running !== false && node.crashed !== true;
    const classes = ['raft-node', leader ? 'leader' : '', partitioned(node) ? 'partitioned' : '', running ? '' : 'down', state.selectedNode === node.id ? 'selected' : ''].filter(Boolean).join(' ');
    const group = svgElement('g', { class: classes, transform: 'translate(' + position.x + ' ' + position.y + ')', tabindex: '0', role: 'button', 'aria-label': 'Inspect Raft node ' + node.id });
    const term = node.currentTerm ?? node.term ?? raft.currentTerm ?? raft.term ?? 0;
    const commit = node.commitIndex ?? raft.commitIndex ?? 0;
    const role = leader ? 'Leader' : String(node.role || node.state || (running ? 'Follower' : 'Down'));
    const detail = role + ' · term ' + term + ' · commit ' + commit + (partitioned(node) ? ' · partitioned' : '') + (running ? '' : ' · stopped');
    group.append(svgElement('title', {}, node.id + ': ' + detail));
    if (leader) {
      group.append(svgElement('circle', { r: 48, class: 'leader-ring' }));
      group.append(svgElement('path', { d: 'M-17 -49 L-11 -63 L0 -53 L11 -63 L17 -49 Z', class: 'raft-crown' }));
    }
    group.append(svgElement('circle', { r: 40, class: 'node-disc' }));
    group.append(svgElement('text', { y: -9, class: 'node-id' }, node.id));
    group.append(svgElement('text', { y: 9, class: 'node-meta' }, role + ' · T' + term));
    group.append(svgElement('text', { y: 24, class: 'node-meta' }, 'commit ' + commit));
    const select = () => {
      state.selectedNode = node.id;
      byId('raft-detail').textContent = node.id + '\n' + detail + '\nlast applied: ' + (node.lastApplied ?? '—') + ' · last log: ' + (node.lastLogIndex ?? '—');
      for (const item of svg.querySelectorAll('.raft-node')) item.classList.remove('selected');
      group.classList.add('selected');
    };
    group.addEventListener('click', select);
    group.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(); }
    });
    svg.append(group);
  }
  const blockedCount = [...dropped].filter((link) => {
    const pair = link.split('->');
    return positions.has(pair[0]) && positions.has(pair[1]);
  }).length;
  updateText('raft-summary', nodes.length + ' nodes · ' + (leaderId ? 'leader ' + leaderId : 'no leader') + (blockedCount ? ' · ' + blockedCount + ' blocked links' : ''));
  if (state.selectedNode === null || !positions.has(state.selectedNode)) {
    byId('raft-detail').textContent = 'Select a node to inspect its term, commit index, and replication state.';
  }
}

/** @param {any} snapshot @returns {void} */
function consumeSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') throw new Error('Invalid metrics snapshot');
  const now = Date.now();
  const requests = finite(snapshot.http && snapshot.http.requestsTotal);
  if (state.previousRequests !== null && now > state.previousSampleTime) {
    state.qps = Math.max(0, requests - state.previousRequests) * 1000 / (now - state.previousSampleTime);
  }
  state.previousRequests = requests;
  state.previousSampleTime = now;
  state.snapshot = snapshot;
  state.history.qps.push(state.qps);
  state.history.p95.push(finite(snapshot.http && snapshot.http.latencyMs && snapshot.http.latencyMs.p95));
  state.history.rss.push(finite(snapshot.process && snapshot.process.memory && snapshot.process.memory.rssBytes));
  for (const history of Object.values(state.history)) {
    if (history.length > HISTORY_LIMIT) history.splice(0, history.length - HISTORY_LIMIT);
  }
  renderOverview(snapshot);
  renderHistoryChart('qps-chart', state.history.qps, { area: true, label: 'Queries per second over the latest 60 samples', formatter: (value) => formatNumber(value, 1) });
  renderHistoryChart('latency-chart', state.history.p95, { color: '#65a9ff', label: 'P95 request latency over the latest 60 samples', formatter: (value) => formatNumber(value, 1) + ' ms' });
  renderHistoryChart('memory-chart', state.history.rss, { area: true, color: '#b69cff', label: 'Resident memory over the latest 60 samples', formatter: formatBytes });
  renderLevels(snapshot.lsm);
  renderRaft(snapshot.raft);
  updateText('last-updated', 'Updated ' + new Date().toLocaleTimeString());
}

/** @returns {Promise<void>} */
async function refreshStats() {
  try { consumeSnapshot(await api('/api/v1/stats')); }
  catch (error) { setNotice('admin-status', error.message, true); }
}

/** @returns {void} */
function stopPolling() {
  if (state.pollTimer !== null) clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

/** @returns {void} */
function startPolling() {
  if (state.paused || state.pollTimer !== null || state.polling) return;
  setConnection('Polling metrics', 'waiting');
  state.polling = true;
  api('/api/v1/stats').then(consumeSnapshot).catch((error) => {
    setConnection('Metrics unavailable', 'offline');
    setNotice('admin-status', error.message, true);
  }).finally(() => {
    state.polling = false;
    if (!state.paused && state.source === null) state.pollTimer = setTimeout(() => {
      state.pollTimer = null;
      startPolling();
    }, 3000);
  });
}

/** @returns {void} */
function disconnectLive() {
  if (state.source !== null) state.source.close();
  state.source = null;
  if (state.reconnectTimer !== null) clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  stopPolling();
}

/** @returns {void} */
function connectLive() {
  if (state.paused || state.source !== null) return;
  if (!('EventSource' in window)) { startPolling(); return; }
  setConnection(state.reconnectAttempts ? 'Reconnecting' : 'Connecting', 'waiting');
  const source = new EventSource('/api/v1/events');
  state.source = source;
  const receive = (event) => {
    try {
      consumeSnapshot(JSON.parse(event.data));
      setNotice('admin-status', '');
    } catch (error) { setNotice('admin-status', error.message, true); }
  };
  source.addEventListener('metrics', receive);
  source.onmessage = receive;
  source.onopen = () => {
    if (state.source !== source) return;
    state.reconnectAttempts = 0;
    stopPolling();
    setConnection('Live via SSE', 'live');
  };
  source.onerror = () => {
    if (state.source !== source) return;
    source.close();
    state.source = null;
    setConnection('SSE interrupted · polling', 'offline');
    startPolling();
    const delay = Math.min(30000, 1000 * 2 ** state.reconnectAttempts);
    state.reconnectAttempts += 1;
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      connectLive();
    }, delay);
  };
}

/** @param {boolean} paused @returns {void} */
function setPaused(paused) {
  state.paused = paused;
  updateText('live-toggle', paused ? 'Resume live' : 'Pause live');
  byId('live-toggle').setAttribute('aria-pressed', String(paused));
  if (paused) { disconnectLive(); setConnection('Paused', 'offline'); }
  else connectLive();
}

/** @param {'flush'|'compact'} operation @returns {Promise<void>} */
async function runAdmin(operation) {
  const button = byId(operation + '-button');
  await busy(button, async () => {
    setNotice('admin-status', operation === 'flush' ? 'Flushing memtables…' : 'Running compaction…');
    try {
      await api(ADMIN_ENDPOINTS[operation], { method: 'POST' });
      setNotice('admin-status', (operation === 'flush' ? 'Flush' : 'Compaction') + ' completed successfully.');
      await refreshStats();
    } catch (error) { setNotice('admin-status', error.message, true); }
  });
}

/** @param {unknown} value @returns {string} */
function cellText(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'object') {
    try { return JSON.stringify(value); }
    catch { return String(value); }
  }
  return String(value);
}

/** @param {string[]} columns @param {unknown[][]} rows @returns {HTMLTableElement} */
function resultTable(columns, rows) {
  const table = element('table', 'result-table');
  const head = element('thead');
  const headerRow = element('tr');
  for (const column of columns) headerRow.append(element('th', '', column));
  head.append(headerRow);
  const body = element('tbody');
  for (const row of rows) {
    const tableRow = element('tr');
    for (const value of row) {
      const cell = element('td', value === null || value === undefined ? 'null' : '', cellText(value));
      tableRow.append(cell);
    }
    body.append(tableRow);
  }
  table.append(head, body);
  return table;
}

/** @param {any} result @param {boolean} explain @returns {void} */
function renderSqlResult(result, explain) {
  const container = byId('sql-result');
  if (explain || result.command === 'EXPLAIN' || result.plan !== undefined) {
    const pre = element('pre', 'result-pre', typeof result.plan === 'string' ? result.plan : JSON.stringify(result, null, 2));
    container.replaceChildren(pre);
    return;
  }
  const sourceRows = Array.isArray(result.rows) ? result.rows : [];
  if (sourceRows.length > 0 && !Array.isArray(sourceRows[0])) {
    const columns = [...new Set(sourceRows.flatMap((row) => Object.keys(row)))];
    container.replaceChildren(resultTable(columns, sourceRows.map((row) => columns.map((column) => row[column]))));
    updateText('sql-result-summary', sourceRows.length + ' rows');
    return;
  }
  if (Array.isArray(result.values) && Array.isArray(result.columns)) {
    const columns = result.columns.map((column, index) => typeof column === 'object' ? column.name || column.alias || 'column_' + (index + 1) : String(column));
    container.replaceChildren(resultTable(columns, result.values));
    updateText('sql-result-summary', result.values.length + ' rows');
    return;
  }
  const summary = { ...result };
  delete summary.rows;
  delete summary.values;
  container.replaceChildren(element('pre', 'result-pre', JSON.stringify(summary, null, 2) || 'Query completed.'));
  updateText('sql-result-summary', result.rowCount !== undefined ? result.rowCount + ' rows' : 'Statement completed');
}

/** @param {boolean} explain @returns {Promise<void>} */
async function executeSql(explain) {
  const button = byId(explain ? 'explain-sql' : 'run-sql');
  await busy(button, async () => {
    setNotice('sql-error', '');
    updateText('sql-result-summary', explain ? 'Planning…' : 'Running…');
    try {
      const query = byId('sql-query').value;
      const result = await api(explain ? '/api/v1/admin/explain' : '/api/v1/sql', {
        method: 'POST', body: { query, params: [] },
      });
      renderSqlResult(result, explain);
      if (explain) updateText('sql-result-summary', 'Explain plan');
    } catch (error) {
      setNotice('sql-error', error.message, true);
      byId('sql-result').replaceChildren(element('p', 'empty-state', 'Query failed. Review the error above.'));
      updateText('sql-result-summary', 'Error');
    }
  });
}

/** @param {Record<string, string>} metric @returns {string} */
function metricName(metric) {
  const entries = Object.entries(metric || {}).filter(([key]) => key !== '__name__');
  const name = metric && metric.__name__ ? metric.__name__ : '';
  if (entries.length === 0) return name || 'value';
  return name + '{' + entries.map(([key, value]) => key + '=' + JSON.stringify(String(value))).join(',') + '}';
}

/** @param {any} data @returns {void} */
function renderPromVector(data) {
  const container = byId('promql-result');
  const result = data.result || [];
  if (data.resultType === 'vector' && Array.isArray(result)) {
    const rows = result.map((series) => [metricName(series.metric), series.value ? series.value[0] : '', series.value ? series.value[1] : '']);
    container.replaceChildren(resultTable(['Series', 'Timestamp (s)', 'Value'], rows));
  } else {
    container.replaceChildren(element('pre', 'result-pre', JSON.stringify(data, null, 2)));
  }
  byId('promql-chart').replaceChildren();
  byId('promql-legend').replaceChildren();
}

/** @param {any[]} result @returns {void} */
function renderPromMatrix(result) {
  const svg = byId('promql-chart');
  const legend = byId('promql-legend');
  svg.replaceChildren();
  legend.replaceChildren();
  svg.setAttribute('viewBox', '0 0 800 260');
  svgTitle(svg, 'PromQL range query line chart');
  const series = result.map((entry) => ({
    name: metricName(entry.metric),
    values: (entry.values || []).map((point) => ({ time: finite(point[0]) * 1000, value: finite(point[1]) })).filter((point) => Number.isFinite(point.value)),
  })).filter((entry) => entry.values.length > 0);
  byId('promql-result').replaceChildren(element('p', 'empty-state', series.length + ' series · ' + series.reduce((sum, entry) => sum + entry.values.length, 0) + ' points'));
  if (series.length === 0) {
    svg.append(svgElement('text', { x: 400, y: 125, class: 'chart-empty' }, 'No range samples returned'));
    return;
  }
  const allPoints = series.flatMap((entry) => entry.values);
  const minimumTime = Math.min(...allPoints.map((point) => point.time));
  const maximumTime = Math.max(...allPoints.map((point) => point.time));
  const minimumValue = Math.min(...allPoints.map((point) => point.value));
  const maximumValue = Math.max(...allPoints.map((point) => point.value));
  const padding = maximumValue === minimumValue ? Math.max(1, Math.abs(maximumValue) * .1) : (maximumValue - minimumValue) * .12;
  const low = minimumValue - padding;
  const high = maximumValue + padding;
  const left = 62;
  const right = 785;
  const top = 12;
  const bottom = 215;
  const x = (time) => left + (right - left) * (time - minimumTime) / Math.max(1, maximumTime - minimumTime);
  const y = (value) => bottom - (bottom - top) * (value - low) / Math.max(Number.EPSILON, high - low);
  for (let index = 0; index <= 4; index += 1) {
    const lineY = top + (bottom - top) * index / 4;
    const value = high - (high - low) * index / 4;
    svg.append(svgElement('line', { x1: left, y1: lineY, x2: right, y2: lineY, class: 'chart-grid-line' }));
    svg.append(svgElement('text', { x: left - 7, y: lineY + 3, 'text-anchor': 'end', class: 'chart-axis-label' }, formatNumber(value)));
  }
  svg.append(svgElement('text', { x: left, y: 242, class: 'chart-axis-label' }, new Date(minimumTime).toLocaleTimeString()));
  svg.append(svgElement('text', { x: right, y: 242, 'text-anchor': 'end', class: 'chart-axis-label' }, new Date(maximumTime).toLocaleTimeString()));
  series.slice(0, 12).forEach((entry, index) => {
    const color = CHART_COLORS[index % CHART_COLORS.length];
    const path = entry.values.map((point, pointIndex) => (pointIndex === 0 ? 'M' : 'L') + x(point.time).toFixed(2) + ' ' + y(point.value).toFixed(2)).join(' ');
    svg.append(svgElement('path', { d: path, class: 'chart-line', style: 'stroke:' + color }));
    const legendItem = element('span', 'legend-item');
    const swatch = element('span', 'legend-swatch');
    swatch.style.background = color;
    legendItem.append(swatch, element('span', '', entry.name));
    legend.append(legendItem);
  });
}

/** @returns {Promise<void>} */
async function executePromql() {
  const button = byId('run-promql');
  await busy(button, async () => {
    setNotice('promql-error', '');
    updateText('promql-result-summary', 'Running…');
    const mode = byId('promql-mode').value;
    try {
      const query = byId('promql-query').value;
      let result;
      if (mode === 'range') {
        const start = Date.parse(byId('promql-start').value);
        const end = Date.parse(byId('promql-end').value);
        if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error('Enter valid range start and end times.');
        result = await api('/api/v1/promql/query_range', {
          method: 'POST', body: { query, start, end, step: byId('promql-step').value },
        });
        renderPromMatrix(result.data.result || []);
      } else {
        result = await api('/api/v1/promql/query', {
          method: 'POST', body: { query, time: Date.now() },
        });
        renderPromVector(result.data);
      }
      updateText('promql-result-summary', mode === 'range' ? 'Range result' : 'Instant result');
    } catch (error) {
      setNotice('promql-error', error.message, true);
      byId('promql-result').replaceChildren(element('p', 'empty-state', 'Query failed. Review the error above.'));
      byId('promql-chart').replaceChildren();
      byId('promql-legend').replaceChildren();
      updateText('promql-result-summary', 'Error');
    }
  });
}

/** @returns {void} */
function updateRangeVisibility() {
  const range = byId('promql-mode').value === 'range';
  byId('range-controls').hidden = !range;
  byId('promql-chart').hidden = !range;
  byId('promql-legend').hidden = !range;
}

/** @returns {void} */
function initializeTheme() {
  let saved = null;
  try { saved = localStorage.getItem('aegis-theme'); } catch { saved = null; }
  const theme = saved === 'light' || saved === 'dark' ? saved : (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  document.documentElement.dataset.theme = theme;
  updateText('theme-toggle', theme === 'light' ? 'Dark theme' : 'Light theme');
  byId('theme-toggle').setAttribute('aria-label', 'Switch to ' + (theme === 'light' ? 'dark' : 'light') + ' theme');
}

/** @returns {void} */
function initializeRange() {
  const end = new Date();
  const start = new Date(end.getTime() - 15 * 60 * 1000);
  const localInput = (date) => new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  byId('promql-start').value = localInput(start);
  byId('promql-end').value = localInput(end);
}

/** @returns {void} */
function initialize() {
  initializeTheme();
  initializeRange();
  byId('theme-toggle').addEventListener('click', () => {
    const theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('aegis-theme', theme); } catch { /* Theme persistence is optional. */ }
    updateText('theme-toggle', theme === 'light' ? 'Dark theme' : 'Light theme');
    byId('theme-toggle').setAttribute('aria-label', 'Switch to ' + (theme === 'light' ? 'dark' : 'light') + ' theme');
  });
  byId('live-toggle').addEventListener('click', () => setPaused(!state.paused));
  byId('refresh-button').addEventListener('click', () => refreshStats());
  byId('flush-button').addEventListener('click', () => runAdmin('flush'));
  byId('compact-button').addEventListener('click', () => runAdmin('compact'));
  byId('refresh-raft').addEventListener('click', async () => {
    setNotice('raft-error', '');
    try {
      const result = await api('/api/v1/raft/status');
      if (state.snapshot) state.snapshot.raft = result.raft;
      else state.snapshot = { raft: result.raft };
      renderRaft(result.raft);
    } catch (error) { setNotice('raft-error', error.message, true); }
  });
  byId('sql-preset').addEventListener('change', (event) => {
    if (event.target.value) byId('sql-query').value = event.target.value;
  });
  byId('promql-preset').addEventListener('change', (event) => {
    if (event.target.value) byId('promql-query').value = event.target.value;
  });
  byId('run-sql').addEventListener('click', () => executeSql(false));
  byId('explain-sql').addEventListener('click', () => executeSql(true));
  byId('run-promql').addEventListener('click', executePromql);
  byId('promql-mode').addEventListener('change', updateRangeVisibility);
  window.addEventListener('pagehide', disconnectLive);
  updateRangeVisibility();
  renderLevels(null);
  renderRaft(null);
  connectLive();
}

initialize();
`;

/**
 * Render the self-contained monitoring dashboard. All dynamic server text is escaped;
 * browser-rendered values are assigned through textContent or SVG/DOM attributes.
 * @param {{ title?: string }} [options]
 * @returns {string}
 */
export function renderDashboardHtml({ title = DEFAULT_TITLE } = {}) {
  if (typeof title !== 'string') throw new TypeError('title must be a string');
  const safeTitle = escapeHtml(title);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark light">
  <title>${safeTitle}</title>
  <style>${DASHBOARD_STYLES}</style>
</head>
<body>
  <a class="skip-link" href="#main-content">Skip to dashboard</a>
  <header class="topbar">
    <div class="brand">
      <svg class="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
        <path d="M16 2 29 9.5v13L16 30 3 22.5v-13Z" fill="none" stroke="currentColor" stroke-width="2"/>
        <path d="m9 19 4-8 4 11 5-10" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      <div><strong>AegisDB</strong><small>Observability console</small></div>
    </div>
    <nav class="main-nav" aria-label="Dashboard sections">
      <a href="#overview">Overview</a><a href="#storage">Storage</a><a href="#cluster">Raft</a><a href="#playground">Playground</a>
    </nav>
    <div class="top-actions">
      <span id="connection-status" class="connection waiting" role="status" aria-live="polite">Connecting</span>
      <button id="refresh-button" type="button" title="Refresh metrics">Refresh</button>
      <button id="live-toggle" type="button" aria-pressed="false">Pause live</button>
      <button id="theme-toggle" type="button">Light theme</button>
    </div>
  </header>
  <main id="main-content">
    <div class="page-heading">
      <div><h1>System monitoring</h1><p>Live storage, consensus, and query telemetry from one zero-dependency console.</p></div>
      <span id="last-updated">Waiting for first sample</span>
    </div>

    <section id="overview" class="dashboard-section" aria-labelledby="overview-title">
      <div class="section-heading"><div><h2 id="overview-title">Overview</h2><p>Current service health and rolling request indicators.</p></div><span id="http-total">0 requests</span></div>
      <dl class="kpi-grid">
        <div class="kpi-card"><dt>Query throughput</dt><dd id="kpi-qps">0</dd><dd class="kpi-detail">requests per second</dd></div>
        <div class="kpi-card"><dt>P50 latency</dt><dd id="kpi-p50">0 ms</dd><dd class="kpi-detail">median HTTP request</dd></div>
        <div class="kpi-card"><dt>P95 latency</dt><dd id="kpi-p95">0 ms</dd><dd class="kpi-detail">95th percentile</dd></div>
        <div class="kpi-card"><dt>P99 latency</dt><dd id="kpi-p99">0 ms</dd><dd class="kpi-detail">99th percentile</dd></div>
        <div class="kpi-card"><dt>LSM SSTables</dt><dd id="kpi-sstables">0</dd><dd id="kpi-sstable-bytes" class="kpi-detail">0 B across L0–L6</dd></div>
        <div class="kpi-card"><dt>BlockCache hit rate</dt><dd id="kpi-cache">0%</dd><dd id="kpi-cache-detail" class="kpi-detail">0 hits · 0 misses</dd></div>
        <div class="kpi-card"><dt>TSDB active series</dt><dd id="kpi-series">0</dd><dd id="kpi-samples" class="kpi-detail">0 samples retained</dd></div>
        <div class="kpi-card"><dt>Write amplification</dt><dd id="kpi-amplification">0×</dd><dd class="kpi-detail">physical / logical bytes</dd></div>
        <div class="kpi-card"><dt>Uptime</dt><dd id="kpi-uptime">00:00:00</dd><dd id="kpi-rss" class="kpi-detail">0 B RSS</dd></div>
      </dl>
    </section>

    <section class="dashboard-section" aria-labelledby="trends-title">
      <div class="section-heading"><div><h2 id="trends-title">Real-time trends</h2><p>Scrolling 60-sample windows streamed over Server-Sent Events.</p></div></div>
      <div class="chart-grid">
        <article class="panel"><div class="panel-header"><h3>Query throughput</h3><span id="chart-qps-latest">0 req/s</span></div><div class="panel-body"><svg id="qps-chart" class="chart" role="img" aria-label="Live QPS area chart"></svg></div></article>
        <article class="panel"><div class="panel-header"><h3>P95 latency</h3><span id="chart-latency-latest">0 ms</span></div><div class="panel-body"><svg id="latency-chart" class="chart" role="img" aria-label="Live P95 latency sparkline"></svg></div></article>
        <article class="panel"><div class="panel-header"><h3>Resident memory</h3><span id="chart-memory-latest">0 B</span></div><div class="panel-body"><svg id="memory-chart" class="chart" role="img" aria-label="Live RSS memory area chart"></svg></div></article>
      </div>
    </section>

    <div id="storage" class="split-panels dashboard-section">
      <section class="panel" aria-labelledby="lsm-title">
        <div class="section-heading panel-header"><div><h2 id="lsm-title">LSM level visualizer</h2><p>SSTable counts, byte distribution, and compaction pressure.</p></div><div class="button-row"><button id="flush-button" type="button">Flush</button><button id="compact-button" class="danger" type="button">Compact</button></div></div>
        <div class="panel-body"><div id="lsm-levels" class="level-list" aria-live="polite"></div><p id="admin-status" class="status-text" role="status" aria-live="polite"></p></div>
      </section>
      <section id="cluster" class="panel" aria-labelledby="raft-title">
        <div class="section-heading panel-header"><div><h2 id="raft-title">Raft cluster topology</h2><p id="raft-summary">Not configured</p></div><button id="refresh-raft" type="button">Refresh topology</button></div>
        <div class="panel-body topology-wrap"><svg id="raft-topology" viewBox="0 0 800 350" role="img" aria-label="Interactive Raft nodes and replication arrows"></svg><pre id="raft-detail" class="raft-detail">Select a node to inspect its state.</pre><p id="raft-error" class="status-text" role="alert"></p></div>
      </section>
    </div>

    <section id="playground" class="dashboard-section" aria-labelledby="playground-title">
      <div class="section-heading"><div><h2 id="playground-title">SQL &amp; PromQL playground</h2><p>Run read-only exploration or data-definition statements against the attached engines.</p></div></div>
      <div class="playground">
        <section class="panel" aria-labelledby="sql-title">
          <div class="panel-header"><h3 id="sql-title">SQL editor</h3><span id="sql-result-summary">Ready</span></div>
          <div class="panel-body">
            <div class="editor-controls"><label class="skip-link" for="sql-preset">SQL sample presets</label><select id="sql-preset" aria-label="SQL sample presets"><option value="">Sample queries…</option><option value="CREATE TABLE metrics (id INT PRIMARY KEY, name TEXT)">Create a metrics table</option><option value="INSERT INTO metrics (id, name) VALUES (1, 'example')">Insert an example row</option><option value="SELECT * FROM metrics ORDER BY id LIMIT 100">Select recent rows</option></select><div class="button-row"><button id="explain-sql" type="button">Explain Plan</button><button id="run-sql" class="primary" type="button">Run SQL</button></div></div>
            <label class="skip-link" for="sql-query">SQL query</label><textarea id="sql-query" spellcheck="false" aria-label="SQL query editor">SELECT * FROM metrics ORDER BY id LIMIT 100</textarea>
            <p id="sql-error" class="query-error" role="alert"></p>
          </div>
          <div id="sql-result" class="result-region" aria-live="polite"><p class="empty-state">Run a query or inspect its execution plan.</p></div>
        </section>
        <section class="panel" aria-labelledby="promql-title">
          <div class="panel-header"><h3 id="promql-title">PromQL editor</h3><span id="promql-result-summary">Ready</span></div>
          <div class="panel-body">
            <div class="editor-controls"><label class="skip-link" for="promql-preset">PromQL sample presets</label><select id="promql-preset" aria-label="PromQL sample presets"><option value="">Sample queries…</option><option value="up">Service availability</option><option value="rate(http_requests_total[5m])">Request rate</option><option value="sum by (job) (process_resident_memory_bytes)">Memory by job</option></select><button id="run-promql" class="primary" type="button">Run PromQL</button></div>
            <label class="skip-link" for="promql-query">PromQL query</label><textarea id="promql-query" spellcheck="false" aria-label="PromQL query editor">up</textarea>
            <div class="query-mode"><label for="promql-mode">Query mode</label><select id="promql-mode"><option value="range" selected>Range</option><option value="instant">Instant</option></select></div><div id="range-controls" class="range-controls"><label>Start (local)<input id="promql-start" type="datetime-local"></label><label>End (local)<input id="promql-end" type="datetime-local"></label><label>Step<input id="promql-step" type="text" value="30s" inputmode="text"></label></div>
            <p id="promql-error" class="query-error" role="alert"></p>
          </div>
          <div id="promql-result" class="result-region" aria-live="polite"><p class="empty-state">Run a range query to draw an SVG time-series chart.</p></div>
          <div class="panel-body"><svg id="promql-chart" class="chart" role="img" aria-label="PromQL range results"></svg><div id="promql-legend" class="series-legend" aria-label="PromQL series legend"></div></div>
        </section>
      </div>
    </section>
  </main>
  <footer><span>AegisDB monitoring · self-contained HTML, CSS, SVG, and JavaScript</span><span>Live transport: SSE with exponential reconnect and polling fallback</span></footer>
  <script type="module">${DASHBOARD_SCRIPT}</script>
</body>
</html>
`;
}

export default renderDashboardHtml;
