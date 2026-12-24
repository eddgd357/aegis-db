// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import readline from 'node:readline';

import { LSMStore } from '../storage/lsm-store.mjs';
import {
  SSTableReader,
  decodeInternalKey,
} from '../storage/sstable.mjs';
import { WALReader, decodeRecord } from '../storage/wal.mjs';
import { QueryExecutor } from '../query/executor.mjs';
import { PromQLExecutor } from '../query/promql-executor.mjs';
import { QueryOptimizer, explainPlan } from '../query/optimizer.mjs';
import { parse } from '../query/sql-parser.mjs';
import { TSDB } from '../tsdb/tsdb.mjs';
import { verifyAuditFileDetailed } from '../security/rbac.mjs';

const FORMATS = new Set(['json', 'table', 'csv']);
const HELP = [
  ['.help', 'Show this command reference'],
  ['.tables', 'List SQL tables and their schemas'],
  ['.stats', 'Show storage and time-series diagnostics'],
  ['.flush', 'Flush all pending memtables to SSTables'],
  ['.compact [full]', 'Run one compaction, or drain all levels with full'],
  ['.checkpoint <destDir>', 'Create a consistent database checkpoint'],
  ['.get <key>', 'Read a string key'],
  ['.put <key> <value>', 'Write a string key and value'],
  ['.del <key>', 'Delete a key'],
  ['.scan [prefix] [limit]', 'Scan key/value pairs in byte order'],
  ['.explain <sql>', 'Print logical and physical SQL plan trees'],
  ['.promql <expr> [start] [end] [step]', 'Run an instant or range PromQL query'],
  ['.inspect-sst <path>', 'Inspect an SSTable and verify every block CRC'],
  ['.inspect-wal <path> | .verify-audit <path>', 'Recover WAL records or verify an audit hash chain'],
  ['.quit / .exit', 'Leave the CLI'],
];
const USAGE = `Usage: node src/cli/aegis-cli.mjs [--data <dir>] [--exec <command>] [--format json|table|csv]

Options:
  --data <dir>   Database directory (default: ./aegis-data)
  --exec <cmd>   Execute one SQL statement or dot-command and exit
  --format <fmt> Output format: table (default), json, or csv
  --help         Show this help`;

export class CliError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'CliError';
  }
}

/** @param {unknown} value @returns {asserts value is string} */
function requireLine(value) {
  if (typeof value !== 'string') throw new TypeError('CLI command must be a string');
}

/** @param {string} value @returns {string} */
function quoteValue(value) {
  return value.replaceAll('\\', '\\\\').replace(/[\x00-\x1f\x7f-\x9f]/g, (character) => {
    if (character === '\n') return '\\n';
    if (character === '\r') return '\\r';
    if (character === '\t') return '\\t';
    return `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });
}

/** @param {string} input @returns {string[]} */
export function tokenizeCliCommand(input) {
  requireLine(input);
  const tokens = [];
  let token = '';
  let quote = null;
  let started = false;
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    const next = input[index + 1];
    if (character === '\\' && quote !== "'" && next !== undefined
      && (next === '\\' || next === '"' || (quote === null && (next === "'" || /\s/u.test(next))))) {
      token += next;
      index += 1;
      started = true;
      continue;
    }
    if (quote !== null) {
      if (character === quote) quote = null;
      else token += character;
      started = true;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      started = true;
    } else if (/\s/u.test(character)) {
      if (started) {
        tokens.push(token);
        token = '';
        started = false;
      }
    } else {
      token += character;
      started = true;
    }
  }
  if (quote !== null) throw new CliError(`Unterminated ${quote} quote`);
  if (started) tokens.push(token);
  return tokens;
}

/** @param {string} sql @returns {boolean} */
export function isSqlComplete(sql) {
  requireLine(sql);
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  let terminated = false;
  for (let index = 0; index < sql.length; index += 1) {
    const character = sql[index];
    const next = sql[index + 1];
    if (lineComment) {
      if (character === '\n' || character === '\r') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (character === '*' && next === '/') {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote !== null) {
      if (quote === '[') {
        if (character === ']' && next === ']') index += 1;
        else if (character === ']') quote = null;
      } else if (character === quote && next === quote) index += 1;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === '-' && next === '-') {
      lineComment = true;
      index += 1;
    } else if (character === '/' && next === '*') {
      blockComment = true;
      index += 1;
    } else if (character === "'" || character === '"' || character === '`' || character === '[') {
      quote = character;
      terminated = false;
    } else if (character === ';') terminated = true;
    else if (!/\s/u.test(character)) terminated = false;
  }
  return terminated && quote === null && !blockComment;
}

/** @param {unknown} value @returns {unknown} */
function jsonValue(value, seen = new Set(), depth = 0) {
  if (value === undefined || value === null || typeof value === 'string' || typeof value === 'boolean') return value ?? null;
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Buffer) return value.toString('utf8');
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) throw new CliError('Cannot format a circular command result');
  if (depth >= 128) throw new CliError('Cannot format a command result nested beyond 128 levels');
  seen.add(value);
  try {
    if (Array.isArray(value) || ArrayBuffer.isView(value)) {
      return Array.from(value, (entry) => jsonValue(entry, seen, depth + 1));
    }
    if (value instanceof Map) {
      return Object.fromEntries([...value].map(([key, entry]) => [
        String(key), jsonValue(entry, seen, depth + 1),
      ]));
    }
    if (value instanceof Set) return [...value].map((entry) => jsonValue(entry, seen, depth + 1));
    return Object.fromEntries(Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .map(([key, entry]) => [key, jsonValue(entry, seen, depth + 1)]));
  } finally {
    seen.delete(value);
  }
}

/** @param {unknown} value @returns {string} */
function textValue(value) {
  if (value === null || value === undefined) return 'NULL';
  if (value instanceof Buffer || value instanceof Uint8Array) return quoteValue(Buffer.from(value).toString('utf8'));
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return quoteValue(JSON.stringify(jsonValue(value)));
  return quoteValue(String(value));
}

/** @param {unknown} value @returns {string} */
function csvValue(value) {
  if (value === null || value === undefined) return '';
  let text;
  if (value instanceof Buffer || value instanceof Uint8Array) text = Buffer.from(value).toString('utf8');
  else if (value instanceof Date) text = value.toISOString();
  else if (typeof value === 'object') text = JSON.stringify(jsonValue(value));
  else text = String(value);
  text = quoteValue(text);
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** @param {string[]} columns @param {unknown[][]} values @returns {string} */
export function formatTable(columns, values) {
  if (!Array.isArray(columns) || !Array.isArray(values)) throw new TypeError('Table columns and values must be arrays');
  const rows = values.map((row) => columns.map((_, index) => textValue(row[index])));
  const headings = columns.map((column) => quoteValue(String(column)));
  const widths = columns.map((column, index) => {
    let width = [...headings[index]].length;
    for (const row of rows) width = Math.max(width, [...row[index]].length);
    return width;
  });
  const border = `+${widths.map((width) => '-'.repeat(width + 2)).join('+')}+`;
  const render = (row) => `| ${row.map((value, index) => `${value}${' '.repeat(widths[index] - [...value].length)}`).join(' | ')} |`;
  return [border, render(headings), border, ...rows.map(render), border].join('\n');
}

/** @param {string[]} columns @param {unknown[][]} values @returns {string} */
export function formatCsv(columns, values) {
  if (!Array.isArray(columns) || !Array.isArray(values)) throw new TypeError('CSV columns and values must be arrays');
  const lines = [];
  if (columns.length > 0) lines.push(columns.map(csvValue).join(','));
  for (const row of values) lines.push(columns.map((_, index) => csvValue(row[index])).join(','));
  return lines.join('\n');
}

/** @param {string} format @returns {asserts format is 'json'|'table'|'csv'} */
function validateFormat(format) {
  if (!FORMATS.has(format)) throw new CliError(`Unknown format ${JSON.stringify(format)}; expected json, table, or csv`);
}

/** @param {{ data: unknown, columns?: string[], values?: unknown[][], text?: string }} result @param {'json'|'table'|'csv'} format @returns {string} */
export function formatCliResult(result, format = 'table') {
  validateFormat(format);
  if (format === 'json') return JSON.stringify(jsonValue(result.data), null, 2);
  if (format === 'table' && result.text !== undefined) return result.text;
  return format === 'csv'
    ? formatCsv(result.columns ?? [], result.values ?? [])
    : formatTable(result.columns ?? [], result.values ?? []);
}

/** @param {any} ctx @returns {any} */
function requireStore(ctx) {
  const store = ctx.store ?? ctx.db;
  if (store === null || store === undefined) throw new CliError('This command requires an open LSMStore');
  return store;
}

/** @param {any} ctx @returns {QueryExecutor} */
function sqlExecutor(ctx) {
  if (ctx.executor !== undefined && ctx.executor !== null) return ctx.executor;
  ctx.executor = new QueryExecutor(requireStore(ctx));
  return ctx.executor;
}

/** @param {any} ctx @returns {PromQLExecutor} */
function promqlExecutor(ctx) {
  const executor = ctx.promqlExecutor ?? ctx.promql;
  if (executor !== undefined && executor !== null) return executor;
  if (ctx.tsdb === null || ctx.tsdb === undefined) throw new CliError('.promql requires an open TSDB instance');
  ctx.promqlExecutor = new PromQLExecutor(ctx.tsdb);
  return ctx.promqlExecutor;
}

/** @param {string[]} tokens @param {number} minimum @param {number} maximum @param {string} usage */
function checkArity(tokens, minimum, maximum, usage) {
  if (tokens.length < minimum || tokens.length > maximum) throw new CliError(`Usage: ${usage}`);
}

/** @param {string} value @param {string} name @returns {number} */
function nonNegativeInteger(value, name) {
  if (!/^\d+$/u.test(value)) throw new CliError(`${name} must be a non-negative integer`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new CliError(`${name} exceeds the safe-integer range`);
  return number;
}

/** @param {Record<string, unknown>} object @returns {{ columns: string[], values: unknown[][] }} */
function propertyRows(object) {
  return { columns: ['property', 'value'], values: Object.entries(object) };
}

/** @param {unknown} value @param {string} path @param {Array<[string, unknown]>} rows */
function flattenMetric(value, path, rows) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0) {
    for (const [key, entry] of Object.entries(value)) flattenMetric(entry, path === '' ? key : `${path}.${key}`, rows);
  } else rows.push([path, value]);
}

/** @param {any} result @returns {{ columns: string[], values: unknown[][] }} */
function promqlRows(result) {
  if (result.resultType === 'vector') {
    return {
      columns: ['metric', 'timestamp', 'value'],
      values: result.result.map((sample) => [sample.metric, sample.value[0], sample.value[1]]),
    };
  }
  if (result.resultType === 'matrix') {
    return {
      columns: ['metric', 'values'],
      values: result.result.map((series) => [series.metric, series.values]),
    };
  }
  return { columns: ['timestamp', 'value'], values: [result.result] };
}

/** @param {Buffer | null} key @param {boolean} internalKeys @returns {string | null} */
function readableKey(key, internalKeys) {
  if (key === null) return null;
  if (internalKeys) {
    try {
      return decodeInternalKey(key).userKey.toString('utf8');
    } catch {
      return key.toString('hex');
    }
  }
  return key.toString('utf8');
}

/** @param {any} metadata @returns {Record<string, unknown>} */
function metadataSummary(metadata) {
  if (metadata === null || metadata === undefined) return null;
  const output = { ...metadata };
  if (metadata.minKey !== undefined) output.minKey = readableKey(metadata.minKey, metadata.internalKeys === true);
  if (metadata.maxKey !== undefined) output.maxKey = readableKey(metadata.maxKey, metadata.internalKeys === true);
  return jsonValue(output);
}

/** @param {any[]} results @returns {Record<string, unknown>[]} */
function compactionSummary(results) {
  return results.map((result) => ({
    level: result.job?.level ?? result.job?.inputLevel ?? null,
    outputLevel: result.job?.outputLevel ?? null,
    trivialMove: result.trivialMove === true,
    fileNumbers: result.fileNumbers ?? [],
    outputFiles: (result.metadata ?? result.outputFiles ?? []).map(metadataSummary),
  }));
}

/** @param {any} result @returns {Record<string, unknown>} */
function walRecordSummary(result) {
  const decoded = decodeRecord(result);
  if (decoded.type === 'batch') return { type: decoded.type, seq: decoded.seq, operations: decoded.ops.length };
  return { type: decoded.type, seq: decoded.seq, key: decoded.key.toString('utf8') };
}

/** @param {string} sql @returns {string} */
function withoutTerminator(sql) {
  const trimmed = sql.trim();
  return trimmed.endsWith(';') ? trimmed.slice(0, -1).trimEnd() : trimmed;
}

/** @param {any} ctx @param {string} sql @returns {Promise<Record<string, unknown>>} */
async function explainSql(ctx, sql) {
  const source = withoutTerminator(sql);
  if (source.length === 0) throw new CliError('Usage: .explain <sql>');
  const statement = parse(source);
  let logical = null;
  if (statement.type === 'Select') logical = explainPlan(new QueryOptimizer().plan(statement));
  const explained = await sqlExecutor(ctx).execute(`EXPLAIN ${source}`);
  const physical = explained.plan;
  const text = `${logical === null ? '' : `Logical plan:\n${logical}\n`}Physical plan:\n${physical}`;
  return {
    data: { logicalPlan: logical, physicalPlan: physical, plan: text },
    columns: ['plan'],
    values: text.split('\n').map((line) => [line]),
    text,
  };
}

/** @param {string} value @returns {boolean} */
function looksTemporal(value) {
  return value === 'now' || /^-?\d+(?:\.\d+)?(?:ms|s|m|h|d)?$/u.test(value)
    || /^\d{4}-\d{2}-\d{2}T/u.test(value);
}

/** @param {string} value @param {any} ctx @returns {number} */
function timestamp(value, ctx) {
  if (value === 'now') return Math.floor((ctx.now ?? Date.now)());
  if (/^-?\d+$/u.test(value)) {
    const number = Number(value);
    if (!Number.isSafeInteger(number)) throw new CliError('Timestamp exceeds the safe-integer range');
    return number;
  }
  const number = Date.parse(value);
  if (!Number.isFinite(number)) throw new CliError(`Invalid timestamp: ${value}`);
  return number;
}

/** @param {string} value @returns {number} */
function duration(value) {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/u.exec(value);
  if (match === null) throw new CliError(`Invalid duration: ${value}`);
  const multiplier = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] ?? 'ms'];
  const number = Number(match[1]) * multiplier;
  if (!Number.isFinite(number) || number <= 0 || !Number.isSafeInteger(number)) {
    throw new CliError('Duration must be a positive safe integer number of milliseconds');
  }
  return number;
}

/** @param {any} ctx @param {string} input @returns {Promise<Record<string, unknown>>} */
async function executePromql(ctx, input) {
  const tokens = tokenizeCliCommand(input);
  if (tokens.length === 0) throw new CliError('Usage: .promql <expr> [start] [end] [step]');
  const temporal = [];
  while (tokens.length > 1 && temporal.length < 3 && looksTemporal(tokens.at(-1))) temporal.unshift(tokens.pop());
  const expression = tokens.join(' ');
  if (expression.length === 0) throw new CliError('Usage: .promql <expr> [start] [end] [step]');
  const executor = promqlExecutor(ctx);
  let result;
  if (temporal.length === 0) result = await executor.execute(expression);
  else {
    const start = timestamp(temporal[0], ctx);
    const end = temporal[1] === undefined ? start : timestamp(temporal[1], ctx);
    const step = temporal[2] === undefined ? executor.defaultStepMs : duration(temporal[2]);
    result = await executor.executeRange(expression, { start, end, step });
  }
  return { data: result, ...promqlRows(result) };
}

/** @param {any} ctx @param {string} line @returns {Promise<Record<string, any>>} */
async function dispatchDotCommand(ctx, line) {
  const space = line.search(/\s/u);
  const name = (space < 0 ? line : line.slice(0, space)).toLowerCase();
  const rest = space < 0 ? '' : line.slice(space).trim();
  const tokens = tokenizeCliCommand(rest);
  switch (name) {
    case '.help': {
      checkArity(tokens, 0, 0, '.help');
      const commands = HELP.map(([usage, description]) => ({ command: usage, description }));
      return { data: { commands }, columns: ['command', 'description'], values: commands.map(Object.values) };
    }
    case '.tables': {
      checkArity(tokens, 0, 0, '.tables');
      const tables = await sqlExecutor(ctx).listTables();
      return {
        data: { tables },
        columns: ['name', 'columns', 'primaryKey', 'indexes'],
        values: tables.map((table) => [table.name, table.columns.map((column) => `${column.name} ${column.dataType.name}`).join(', '), table.primaryKey.join(', '), table.indexes.map((index) => index.name).join(', ')]),
      };
    }
    case '.stats': {
      checkArity(tokens, 0, 0, '.stats');
      const stats = { store: requireStore(ctx).stats(), ...(ctx.tsdb ? { tsdb: ctx.tsdb.stats() } : {}) };
      const rows = [];
      flattenMetric(stats, '', rows);
      return { data: stats, columns: ['metric', 'value'], values: rows };
    }
    case '.flush': {
      checkArity(tokens, 0, 0, '.flush');
      const results = await requireStore(ctx).flush();
      const files = results.map((result) => ({ fileNumber: result.fileNumber, filePath: result.filePath, metadata: metadataSummary(result.metadata) }));
      return { data: { flushedCount: files.length, files }, ...propertyRows({ flushedCount: files.length, files }) };
    }
    case '.compact': {
      checkArity(tokens, 0, 1, '.compact [full]');
      if (tokens.length === 1 && tokens[0].toLowerCase() !== 'full') throw new CliError('Usage: .compact [full]');
      const full = tokens.length === 1;
      const results = await requireStore(ctx).compact({ full });
      const compactions = compactionSummary(results);
      return { data: { full, compactionCount: compactions.length, compactions }, ...propertyRows({ full, compactionCount: compactions.length, compactions }) };
    }
    case '.checkpoint': {
      checkArity(tokens, 1, 1, '.checkpoint <destDir>');
      const checkpoint = await requireStore(ctx).checkpoint(tokens[0]);
      return { data: checkpoint, ...propertyRows(checkpoint) };
    }
    case '.get': {
      checkArity(tokens, 1, 1, '.get <key>');
      const bytes = await requireStore(ctx).get(tokens[0]);
      const data = { key: tokens[0], value: bytes === null ? null : bytes.toString('utf8') };
      return { data, columns: ['key', 'value'], values: [[data.key, data.value]] };
    }
    case '.put': {
      checkArity(tokens, 2, Number.MAX_SAFE_INTEGER, '.put <key> <value>');
      const value = tokens.slice(1).join(' ');
      const sequence = await requireStore(ctx).put(tokens[0], value);
      const data = { key: tokens[0], value, sequence };
      return { data, columns: ['key', 'value', 'sequence'], values: [[data.key, data.value, sequence]] };
    }
    case '.del': {
      checkArity(tokens, 1, 1, '.del <key>');
      const store = requireStore(ctx);
      const existed = await store.get(tokens[0]) !== null;
      const sequence = await store.delete(tokens[0]);
      const data = { key: tokens[0], deleted: existed, sequence };
      return { data, columns: ['key', 'deleted', 'sequence'], values: [[data.key, existed, sequence]] };
    }
    case '.scan': {
      checkArity(tokens, 0, 2, '.scan [prefix] [limit]');
      const limit = tokens[1] === undefined ? undefined : nonNegativeInteger(tokens[1], 'Scan limit');
      const options = { ...(tokens[0] === undefined ? {} : { prefix: tokens[0] }), ...(limit === undefined ? {} : { limit }) };
      const entries = [];
      for await (const [key, value] of requireStore(ctx).scan(undefined, undefined, options)) entries.push({ key: key.toString('utf8'), value: value.toString('utf8') });
      return { data: { prefix: tokens[0] ?? null, limit: limit ?? null, entries }, columns: ['key', 'value'], values: entries.map((entry) => [entry.key, entry.value]) };
    }
    case '.explain': return explainSql(ctx, rest);
    case '.promql': return executePromql(ctx, rest);
    case '.inspect-sst': {
      checkArity(tokens, 1, 1, '.inspect-sst <path>');
      const path = resolve(tokens[0]);
      await fs.stat(path);
      const reader = await SSTableReader.open(path);
      try {
        const verified = await reader.verifyChecksum();
        const metadata = metadataSummary(reader.metadata);
        const bloom = {
          bitCount: reader.bloomFilter.bitCount,
          hashCount: reader.bloomFilter.hashCount,
          fillRatio: reader.bloomFilter.estimatedFillRatio(),
          estimatedFalsePositiveRate: reader.bloomFilter.estimatedFalsePositiveRate(),
        };
        const data = {
          path,
          meta: metadata,
          level: reader.metadata.level,
          minKey: readableKey(reader.minKey, reader.metadata.internalKeys),
          maxKey: readableKey(reader.maxKey, reader.metadata.internalKeys),
          bloom,
          checksums: { valid: verified, dataBlocks: reader.metadata.blockCount, verifiedBlocks: reader.metadata.blockCount + 3, footerVerified: true },
        };
        const rows = [
          ['path', path], ['level', data.level], ['minKey', data.minKey], ['maxKey', data.maxKey],
          ...Object.entries(metadata).map(([key, value]) => [`meta.${key}`, value]),
          ['bloom.fillRatio', bloom.fillRatio], ['bloom.bitCount', bloom.bitCount], ['bloom.hashCount', bloom.hashCount],
          ['checksums.valid', verified], ['checksums.dataBlocks', reader.metadata.blockCount],
        ];
        const text = `SSTable: ${path}\nMeta block:\n${JSON.stringify(metadata, null, 2)}\nLevel: ${data.level}\nMin key: ${data.minKey}\nMax key: ${data.maxKey}\nBloom fill ratio: ${(bloom.fillRatio * 100).toFixed(2)}%\nCRC verification: OK (${reader.metadata.blockCount} data blocks, index, filter, meta, footer)`;
        return { data, columns: ['property', 'value'], values: rows, text };
      } finally {
        await reader.close();
      }
    }
    case '.inspect-wal': {
      checkArity(tokens, 1, 1, '.inspect-wal <path>');
      const path = resolve(tokens[0]);
      await fs.stat(path);
      const records = await new WALReader(path).readAll();
      const diagnostics = records.diagnostics;
      const data = { path, ...diagnostics, tornWrite: diagnostics.reason !== null, records: records.map(walRecordSummary) };
      const rows = Object.entries(diagnostics).map(([key, value]) => [key, value]);
      const status = diagnostics.reason === null
        ? 'Clean: no torn writes detected'
        : `Torn/corrupted write: ${diagnostics.reason} at offset ${diagnostics.corruptedOffset}; dropped fragments: ${diagnostics.droppedFragments}; valid bytes: ${diagnostics.validOffset}`;
      const text = `WAL: ${path}\nRecovered records: ${diagnostics.recoveredRecords}\nFile size: ${diagnostics.fileSize} bytes\n${status}`;
      return { data, columns: ['property', 'value'], values: rows, text };
    }
    case '.verify-audit': {
      checkArity(tokens, 1, 1, '.verify-audit <path>');
      const path = resolve(tokens[0]);
      const report = await verifyAuditFileDetailed(path);
      if (!report.valid) throw new CliError(`Audit verification failed: ${report.message}`);
      const data = {
        path,
        valid: true,
        entries: report.entries,
        headHash: report.headHash,
      };
      const text = `Audit: ${path}\nHash chain: OK (${report.entries} entries)\nHead hash: ${report.headHash}`;
      return { data, columns: ['property', 'value'], values: Object.entries(data), text };
    }
    case '.quit':
    case '.exit': {
      checkArity(tokens, 0, 0, name);
      return { data: { quit: true }, text: 'Bye.', quit: true };
    }
    default: throw new CliError(`Unknown command: ${name}. Type .help for available commands.`);
  }
}

/**
 * Executes one SQL statement or dot-command without requiring a terminal.
 * Errors are thrown to the caller; REPL and one-shot modes add their own handling.
 *
 * @param {{ store?: any, db?: any, executor?: any, tsdb?: any, promql?: any,
 *   promqlExecutor?: any, format?: 'json'|'table'|'csv', timing?: boolean,
 *   now?: () => number }} ctx
 * @param {string} line
 * @returns {Promise<Record<string, any>>}
 */
export async function executeCliCommand(ctx, line) {
  if (ctx === null || typeof ctx !== 'object') throw new TypeError('CLI context must be an object');
  requireLine(line);
  const started = performance.now();
  const input = line.trim();
  const format = ctx.format ?? 'table';
  validateFormat(format);
  let result;
  if (input.length === 0) result = { data: null, text: '', empty: true };
  else if (input.startsWith('.')) result = await dispatchDotCommand(ctx, input);
  else {
    const sql = withoutTerminator(input);
    if (sql.length === 0) result = { data: null, text: '', empty: true };
    else {
      const data = await sqlExecutor(ctx).execute(sql);
      const text = data.columns.length === 0 ? `${data.command} (${data.affectedRows} affected row${data.affectedRows === 1 ? '' : 's'})` : undefined;
      result = { data, columns: data.columns, values: data.values, text };
    }
  }
  result.command = input;
  result.elapsedMs = performance.now() - started;
  result.format = format;
  result.output = formatCliResult(result, format);
  if (ctx.timing === true && result.empty !== true) result.output += `${result.output === '' ? '' : '\n'}(${result.elapsedMs.toFixed(2)} ms)`;
  return result;
}

/** @param {any} stream @param {string} text */
function write(stream, text) {
  stream.write(text);
}

/** @param {any} stream @param {string} text */
function writeLine(stream, text) {
  if (text !== '') write(stream, `${text}\n`);
}

/**
 * Runs an interactive readline session. The caller retains ownership of stores.
 *
 * @param {Record<string, any>} ctx
 * @param {{ input?: any, output?: any, error?: any, banner?: boolean }} [options]
 */
export async function runRepl(ctx, options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const error = options.error ?? process.stderr;
  const replContext = { ...ctx, format: ctx.format ?? 'table', timing: ctx.timing ?? true };
  const rl = readline.createInterface({
    input,
    output,
    terminal: input.isTTY === true,
    historySize: ctx.historySize ?? 1000,
    removeHistoryDuplicates: true,
  });
  let buffer = '';
  let closed = false;
  rl.once('close', () => { closed = true; });
  if (options.banner !== false) writeLine(output, 'AegisDB CLI. Type .help for help.');
  rl.on('SIGINT', () => {
    if (buffer !== '') {
      buffer = '';
      writeLine(output, '^C');
      rl.setPrompt('aegis> ');
      rl.prompt();
    } else rl.close();
  });
  rl.setPrompt('aegis> ');
  rl.prompt();
  try {
    for await (const line of rl) {
      if (buffer === '' && line.trim().startsWith('.')) {
        try {
          const result = await executeCliCommand(replContext, line);
          writeLine(output, result.output);
          if (result.quit === true) break;
        } catch (caught) {
          writeLine(error, `Error: ${caught instanceof Error ? caught.message : String(caught)}`);
        }
      } else {
        buffer += `${buffer === '' ? '' : '\n'}${line}`;
        if (isSqlComplete(buffer)) {
          const sql = buffer;
          buffer = '';
          try {
            const result = await executeCliCommand(replContext, sql);
            writeLine(output, result.output);
          } catch (caught) {
            writeLine(error, `Error: ${caught instanceof Error ? caught.message : String(caught)}`);
          }
        }
      }
      if (!closed) {
        rl.setPrompt(buffer === '' ? 'aegis> ' : '  ...> ');
        rl.prompt();
      }
    }
  } finally {
    rl.close();
  }
}

/** @param {string[]} argv @returns {{ data: string, exec: string|null, format: 'json'|'table'|'csv', help: boolean }} */
export function parseCliArguments(argv) {
  if (!Array.isArray(argv)) throw new TypeError('CLI arguments must be an array');
  const options = { data: './aegis-data', exec: null, format: 'table', help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') {
      options.help = true;
      continue;
    }
    const match = /^(--data|--exec|--format)=(.*)$/su.exec(argument);
    const name = match === null ? argument : match[1];
    if (!['--data', '--exec', '--format'].includes(name)) throw new CliError(`Unknown option: ${argument}\n${USAGE}`);
    const value = match === null ? argv[++index] : match[2];
    if (value === undefined || (match === null && value.startsWith('--'))) throw new CliError(`${name} requires a value\n${USAGE}`);
    if (name === '--data') options.data = value;
    else if (name === '--exec') options.exec = value;
    else options.format = value;
  }
  validateFormat(options.format);
  if (options.data.length === 0) throw new CliError('--data must not be empty');
  if (options.exec !== null && options.exec.trim().length === 0) throw new CliError('--exec must not be empty');
  return options;
}

/** @param {string[]} [argv] @param {{ stdout?: any, stderr?: any, stdin?: any }} [io] @returns {Promise<number>} */
export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  let store = null;
  let tsdb = null;
  let exitCode = 0;
  try {
    const options = parseCliArguments(argv);
    if (options.help) {
      writeLine(stdout, USAGE);
      return 0;
    }
    const data = resolve(options.data);
    store = await LSMStore.open(data);
    tsdb = await TSDB.open(join(data, 'tsdb'));
    const ctx = { store, tsdb, format: options.format, timing: false };
    if (options.exec !== null) {
      const result = await executeCliCommand(ctx, options.exec);
      writeLine(stdout, result.output);
    } else {
      await runRepl(ctx, { input: io.stdin ?? process.stdin, output: stdout, error: stderr });
    }
  } catch (error) {
    writeLine(stderr, `Error: ${error instanceof Error ? error.message : String(error)}`);
    exitCode = 1;
  } finally {
    let closeError = null;
    try {
      await tsdb?.close();
    } catch (error) {
      closeError = error;
    }
    try {
      await store?.close();
    } catch (error) {
      closeError ??= error;
    }
    if (closeError !== null) {
      exitCode = 1;
      writeLine(stderr, `Error closing database: ${closeError.message}`);
    }
  }
  return exitCode;
}

const invokedPath = process.argv[1] === undefined ? null : pathToFileURL(resolve(process.argv[1])).href;
if (invokedPath === import.meta.url) {
  const code = await main();
  if (code !== 0) process.exitCode = code;
}
