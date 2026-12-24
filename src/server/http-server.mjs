// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { isAbsolute } from 'node:path';
import { performance } from 'node:perf_hooks';

import { QueryExecutionError, QueryExecutor } from '../query/executor.mjs';
import { PromQLExecutionError, PromQLExecutor } from '../query/promql-executor.mjs';
import { renderDashboardHtml } from './dashboard.mjs';
import { PromQLSyntaxError, parseDuration } from '../query/promql-parser.mjs';
import { parse, SqlSyntaxError } from '../query/sql-parser.mjs';
import { tableName } from '../query/executor/shared.mjs';
import { loadTlsOptions } from '../security/tls.mjs';
import { Governance, GovernanceError, RateLimitError } from './governance.mjs';

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_SSE_INTERVAL_MS = 1000;
const DEFAULT_SSE_MAX_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_SCAN_LIMIT = 100;
const MAX_SCAN_LIMIT = 10_000;
const LATENCY_BUCKETS_SECONDS = Object.freeze([
  0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
]);
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
const ROUTES = Object.freeze({
  '/': ['GET'],
  '/healthz': ['GET'],
  '/readyz': ['GET'],
  '/openapi.json': ['GET'],
  '/metrics': ['GET'],
  '/api/v1/stats': ['GET'],
  '/api/v1/events': ['GET'],
  '/api/v1/kv': ['GET'],
  '/api/v1/sql': ['POST'],
  '/api/v1/promql/query': ['POST'],
  '/api/v1/promql/query_range': ['POST'],
  '/api/v1/tsdb/ingest': ['POST'],
  '/api/v1/admin/flush': ['POST'],
  '/api/v1/admin/compact': ['POST'],
  '/api/v1/admin/explain': ['POST'],
  '/api/v1/raft/status': ['GET'],
});

/** @param {string} name */
function schemaRef(name) {
  return { $ref: `#/components/schemas/${name}` };
}

/** @param {string} description @param {object} schema */
function jsonResponse(description, schema) {
  return { description, content: { 'application/json': { schema } } };
}

/** @param {...string} statuses */
function errorResponses(...statuses) {
  const names = {
    400: 'BadRequest',
    401: 'Unauthorized',
    403: 'Forbidden',
    404: 'NotFound',
    405: 'MethodNotAllowed',
    413: 'PayloadTooLarge',
    429: 'TooManyRequests',
    500: 'InternalError',
    503: 'ServiceUnavailable',
  };
  return Object.fromEntries(statuses.map((status) => [status, {
    $ref: `#/components/responses/${names[status]}`,
  }]));
}

/**
 * @param {string} operationId
 * @param {string} summary
 * @param {Record<string, object>} success
 * @param {string[]} errors
 * @param {object} [fields]
 */
function openAPIOperation(operationId, summary, success, errors, fields = {}) {
  return {
    operationId,
    summary,
    ...fields,
    responses: { ...success, ...errorResponses(...errors) },
  };
}

const TIMESTAMP_SCHEMA = {
  description: 'Unix timestamp in milliseconds; numeric strings and null are accepted as input.',
  oneOf: [
    { type: 'integer', minimum: -Number.MAX_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
    { type: 'string', pattern: '^-?\\d+$' },
    { type: 'null' },
  ],
};
const STEP_SCHEMA = {
  description: 'Positive step in milliseconds or a PromQL duration such as 30s.',
  oneOf: [
    { type: 'number', exclusiveMinimum: 0 },
    { type: 'string', minLength: 1 },
    { type: 'null' },
  ],
};
const SAMPLE_SCHEMA = {
  type: 'object',
  required: ['metric', 'value'],
  properties: {
    metric: { type: 'string', minLength: 1 },
    labels: { type: 'object', additionalProperties: { type: 'string' } },
    timestamp: TIMESTAMP_SCHEMA,
    ts: TIMESTAMP_SCHEMA,
    value: { type: 'number' },
  },
};
const ERROR_JSON_CONTENT = {
  'application/json': { schema: schemaRef('Error') },
};

const OPENAPI_DOCUMENT = Object.freeze({
  openapi: '3.1.0',
  info: {
    title: 'AegisDB HTTP API',
    version: '0.3.0',
    description: 'HTTP/1.1 access to AegisDB storage, time-series, query, Raft, and observability features. Bearer authentication is applied when authToken or RBAC is configured. Health and readiness probes are always public; the dashboard and this document follow the same authentication policy as the API. Every route, including unauthenticated preflight, returns CORS headers.',
  },
  jsonSchemaDialect: 'https://json-schema.org/draft/2020-12/schema',
  servers: [{ url: '/', description: 'The server that returned this document' }],
  security: [{ bearerAuth: [] }],
  'x-cors': {
    defaultAllowedOrigin: '*',
    allowedMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type'],
    maxAgeSeconds: 600,
    preflightAuthentication: 'none',
  },
  paths: {
    '/': {
      get: openAPIOperation('getDashboard', 'Serve the monitoring dashboard or service description', {
        200: {
          description: 'Dashboard HTML by default, or a JSON service description when dashboard rendering is disabled.',
          content: {
            'text/html': { schema: { type: 'string' } },
            'application/json': { schema: schemaRef('ServiceDescription') },
          },
        },
      }, ['400', '401', '405', '429', '500']),
    },
    '/healthz': {
      get: openAPIOperation('getHealth', 'Return process health', {
        200: jsonResponse('The HTTP process is healthy.', schemaRef('Health')),
      }, ['400', '405', '429', '500'], { security: [] }),
    },
    '/readyz': {
      get: openAPIOperation('getReadiness', 'Return storage and server readiness', {
        200: jsonResponse('The server and attached components are ready.', schemaRef('Readiness')),
      }, ['400', '405', '429', '500', '503'], { security: [] }),
    },
    '/openapi.json': {
      get: openAPIOperation('getOpenAPI', 'Return this OpenAPI 3.1 document', {
        200: jsonResponse('The complete HTTP API description.', schemaRef('OpenAPIDocument')),
      }, ['400', '401', '405', '429', '500']),
    },
    '/metrics': {
      get: openAPIOperation('getMetrics', 'Return Prometheus metrics', {
        200: {
          description: 'Prometheus text exposition format 0.0.4.',
          content: { 'text/plain': { schema: { type: 'string' } } },
        },
      }, ['400', '401', '405', '429', '500']),
    },
    '/api/v1/stats': {
      get: openAPIOperation('getStats', 'Return unified component and process statistics', {
        200: jsonResponse('A live statistics snapshot; host paths are redacted for non-administrators.', schemaRef('Stats')),
      }, ['400', '401', '403', '405', '429', '500']),
    },
    '/api/v1/events': {
      get: openAPIOperation('getStatsEvents', 'Stream statistics as Server-Sent Events', {
        200: {
          description: 'An SSE stream containing an immediate metrics event followed by periodic events.',
          content: { 'text/event-stream': { schema: { type: 'string' } } },
        },
      }, ['400', '401', '403', '405', '429', '500']),
    },
    '/api/v1/raft/status': {
      get: openAPIOperation('getRaftStatus', 'Return attached Raft cluster status', {
        200: jsonResponse('The attached cluster or simulator snapshot.', schemaRef('RaftStatus')),
      }, ['400', '401', '405', '429', '500', '503']),
    },
    '/api/v1/kv': {
      get: openAPIOperation('scanKV', 'Scan key-value entries by prefix', {
        200: jsonResponse('Matching entries in storage byte order.', schemaRef('KVScanResult')),
      }, ['400', '401', '403', '405', '429', '500', '503'], {
        parameters: [
          {
            name: 'prefix',
            in: 'query',
            required: false,
            description: 'UTF-8 key prefix; an empty prefix scans all user keys.',
            schema: { type: 'string', default: '' },
          },
          {
            name: 'limit',
            in: 'query',
            required: false,
            description: 'Maximum number of entries to return.',
            schema: { type: 'integer', minimum: 0, maximum: 10_000, default: 100 },
          },
        ],
      }),
    },
    '/api/v1/kv/{key}': {
      parameters: [{
        name: 'key',
        in: 'path',
        required: true,
        description: 'Percent-encoded UTF-8 storage key.',
        schema: { type: 'string', minLength: 1 },
      }],
      get: openAPIOperation('getKV', 'Read one key-value entry', {
        200: jsonResponse('The value as UTF-8 and padded base64.', schemaRef('KVValue')),
      }, ['400', '401', '403', '404', '405', '429', '500', '503']),
      put: openAPIOperation('putKV', 'Write one raw or JSON-encoded value', {
        200: jsonResponse('The committed write and its sequence number.', schemaRef('KVWriteResult')),
      }, ['400', '401', '403', '405', '413', '429', '500', '503'], {
        requestBody: {
          required: false,
          description: 'A raw byte/string body, or a JSON value envelope. An empty raw body stores an empty value.',
          content: {
            'application/json': { schema: schemaRef('KVWrite') },
            'text/plain': { schema: { type: 'string' } },
            'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
          },
        },
      }),
      delete: openAPIOperation('deleteKV', 'Delete one key', {
        200: jsonResponse('Whether the key existed before deletion.', schemaRef('KVDeleteResult')),
      }, ['400', '401', '403', '405', '429', '500', '503']),
    },
    '/api/v1/sql': {
      post: openAPIOperation('executeSQL', 'Parse and execute a SQL statement', {
        200: jsonResponse('The QueryExecutor result for the statement.', schemaRef('SQLResult')),
      }, ['400', '401', '403', '405', '413', '429', '500', '503'], {
        requestBody: {
          required: true,
          content: { 'application/json': { schema: schemaRef('SQLRequest') } },
        },
      }),
    },
    '/api/v1/admin/explain': {
      post: openAPIOperation('explainSQL', 'Explain a SQL statement without executing its underlying operation', {
        200: jsonResponse('The logical and physical query plan.', schemaRef('SQLResult')),
      }, ['400', '401', '403', '405', '413', '429', '500', '503'], {
        requestBody: {
          required: true,
          content: { 'application/json': { schema: schemaRef('SQLRequest') } },
        },
      }),
    },
    '/api/v1/promql/query': {
      post: openAPIOperation('executePromQLInstant', 'Execute an instant PromQL query', {
        200: jsonResponse('A Prometheus-compatible instant-query envelope.', schemaRef('PromQLResult')),
      }, ['400', '401', '403', '405', '413', '429', '500', '503'], {
        requestBody: {
          required: true,
          content: { 'application/json': { schema: schemaRef('PromQLInstantRequest') } },
        },
      }),
    },
    '/api/v1/promql/query_range': {
      post: openAPIOperation('executePromQLRange', 'Execute a range PromQL query', {
        200: jsonResponse('A Prometheus-compatible range-query envelope.', schemaRef('PromQLResult')),
      }, ['400', '401', '403', '405', '413', '429', '500', '503'], {
        requestBody: {
          required: true,
          content: { 'application/json': { schema: schemaRef('PromQLRangeRequest') } },
        },
      }),
    },
    '/api/v1/tsdb/ingest': {
      post: openAPIOperation('ingestTSDB', 'Ingest one sample or a batch of samples', {
        201: jsonResponse('The number of samples accepted by the TSDB.', schemaRef('IngestResult')),
      }, ['400', '401', '403', '405', '413', '429', '500', '503'], {
        requestBody: {
          required: true,
          content: { 'application/json': { schema: schemaRef('TSDBIngestRequest') } },
        },
      }),
    },
    '/api/v1/admin/flush': {
      post: openAPIOperation('flushStorage', 'Flush attached LSM and TSDB storage', {
        200: jsonResponse('Maintenance results from each attached engine.', schemaRef('AdminResult')),
      }, ['400', '401', '403', '405', '413', '429', '500', '503']),
    },
    '/api/v1/admin/compact': {
      post: openAPIOperation('compactStorage', 'Compact attached LSM and TSDB storage', {
        200: jsonResponse('Maintenance results from each attached engine.', schemaRef('AdminResult')),
      }, ['400', '401', '403', '405', '413', '429', '500', '503']),
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'AegisDB token or RBAC session',
        description: 'Send Authorization: Bearer <token>. Health and readiness are public; all other routes require authentication when it is configured.',
      },
    },
    schemas: {
      Error: {
        type: 'object',
        required: ['error', 'code'],
        properties: {
          error: { type: 'string', description: 'Human-readable error message.' },
          code: { type: 'string', description: 'Stable machine-readable error code.' },
          line: { type: 'integer', minimum: 1 },
          col: { type: 'integer', minimum: 1 },
          permission: { type: 'string' },
          key: { type: 'string' },
          retryAfterMs: { type: ['integer', 'null'], minimum: 0 },
          retryAfterSeconds: { type: ['number', 'null'], minimum: 0 },
        },
      },
      Health: {
        type: 'object',
        required: ['status', 'healthy'],
        properties: {
          status: { type: 'string', const: 'ok' },
          healthy: { type: 'boolean', const: true },
        },
      },
      Readiness: {
        type: 'object',
        required: ['status', 'ready'],
        properties: {
          status: { type: 'string', enum: ['ready', 'unavailable'] },
          ready: { type: 'boolean' },
        },
      },
      OpenAPIDocument: {
        type: 'object',
        required: ['openapi', 'info', 'paths', 'components'],
        properties: {
          openapi: { type: 'string', const: '3.1.0' },
          info: { type: 'object' },
          paths: { type: 'object' },
          components: { type: 'object' },
        },
      },
      ServiceDescription: {
        type: 'object',
        required: ['service', 'status', 'endpoints'],
        properties: {
          service: { type: 'string', const: 'aegis-db' },
          status: { type: 'string', const: 'ok' },
          endpoints: { type: 'array', items: { type: 'string' } },
        },
      },
      Stats: {
        type: 'object',
        description: 'Live HTTP, process, LSM, TSDB, Raft, and governance statistics.',
      },
      RaftStatus: {
        type: 'object',
        required: ['status', 'raft'],
        properties: {
          status: { type: 'string', const: 'ok' },
          raft: { type: ['object', 'null'] },
        },
      },
      KVEntry: {
        type: 'object',
        required: ['key', 'value', 'valueBase64'],
        properties: {
          key: { type: 'string' },
          value: { type: 'string' },
          valueBase64: { type: 'string', contentEncoding: 'base64' },
        },
      },
      KVValue: {
        allOf: [schemaRef('KVEntry'), {
          type: 'object',
          required: ['encoding'],
          properties: { encoding: { type: 'string', const: 'utf8' } },
        }],
      },
      KVWrite: {
        type: 'object',
        description: 'Use value directly, or supply padded base64 through valueBase64 or encoding=base64.',
        properties: {
          value: {},
          valueBase64: { type: 'string', contentEncoding: 'base64' },
          encoding: { type: 'string', enum: ['base64', 'utf8'] },
        },
        anyOf: [{ required: ['value'] }, { required: ['valueBase64'] }],
      },
      KVWriteResult: {
        type: 'object',
        required: ['status', 'key', 'sequence', 'bytes'],
        properties: {
          status: { type: 'string', const: 'success' },
          key: { type: 'string' },
          sequence: { type: 'integer', minimum: 0 },
          bytes: { type: 'integer', minimum: 0 },
        },
      },
      KVDeleteResult: {
        type: 'object',
        required: ['status', 'key', 'deleted'],
        properties: {
          status: { type: 'string', const: 'success' },
          key: { type: 'string' },
          deleted: { type: 'boolean' },
        },
      },
      KVScanResult: {
        type: 'object',
        required: ['entries', 'items', 'count', 'prefix', 'limit'],
        properties: {
          entries: { type: 'array', items: schemaRef('KVEntry') },
          items: { type: 'array', items: schemaRef('KVEntry') },
          count: { type: 'integer', minimum: 0 },
          prefix: { type: 'string' },
          limit: { type: 'integer', minimum: 0, maximum: 10_000 },
        },
      },
      SQLRequest: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', minLength: 1 },
          params: { type: 'array', items: {} },
        },
      },
      SQLResult: {
        type: 'object',
        description: 'Statement-dependent QueryExecutor output, such as rows, rowCount, affectedRows, command, or plan.',
      },
      PromQLInstantRequest: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', minLength: 1 },
          time: TIMESTAMP_SCHEMA,
          timestamp: TIMESTAMP_SCHEMA,
          ts: TIMESTAMP_SCHEMA,
        },
      },
      PromQLRangeRequest: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', minLength: 1 },
          start: TIMESTAMP_SCHEMA,
          startTs: TIMESTAMP_SCHEMA,
          end: TIMESTAMP_SCHEMA,
          endTs: TIMESTAMP_SCHEMA,
          step: STEP_SCHEMA,
          stepMs: STEP_SCHEMA,
        },
      },
      PromQLResult: {
        type: 'object',
        required: ['status', 'data'],
        properties: {
          status: { type: 'string', const: 'success' },
          data: { type: 'object' },
        },
      },
      TSDBSample: SAMPLE_SCHEMA,
      TSDBIngestRequest: {
        oneOf: [
          { type: 'array', items: schemaRef('TSDBSample') },
          { type: 'object', required: ['samples'], properties: { samples: { type: 'array', items: schemaRef('TSDBSample') } } },
          { type: 'object', required: ['records'], properties: { records: { type: 'array', items: schemaRef('TSDBSample') } } },
          { type: 'object', required: ['batch'], properties: { batch: { type: 'array', items: schemaRef('TSDBSample') } } },
          schemaRef('TSDBSample'),
        ],
      },
      IngestResult: {
        type: 'object',
        required: ['status', 'ingested'],
        properties: {
          status: { type: 'string', const: 'success' },
          ingested: { type: 'integer', minimum: 1 },
          sample: {},
        },
      },
      AdminResult: {
        type: 'object',
        required: ['status', 'lsm', 'tsdb'],
        properties: {
          status: { type: 'string', const: 'success' },
          lsm: {},
          tsdb: {},
        },
      },
    },
    responses: {
      BadRequest: { description: 'Malformed URL, JSON, parameter, query, or request body.', content: ERROR_JSON_CONTENT },
      Unauthorized: {
        description: 'A Bearer token is missing or invalid.',
        headers: { 'WWW-Authenticate': { required: true, schema: { type: 'string' } } },
        content: ERROR_JSON_CONTENT,
      },
      Forbidden: { description: 'The authenticated principal lacks the required permission.', content: ERROR_JSON_CONTENT },
      NotFound: { description: 'The requested key does not exist.', content: ERROR_JSON_CONTENT },
      MethodNotAllowed: {
        description: 'The path does not support this HTTP method.',
        headers: { Allow: { required: true, schema: { type: 'string' } } },
        content: ERROR_JSON_CONTENT,
      },
      PayloadTooLarge: { description: 'The body exceeds the configured maxBodyBytes.', content: ERROR_JSON_CONTENT },
      TooManyRequests: {
        description: 'Rate or quota governance rejected the request.',
        headers: { 'Retry-After': { required: false, schema: { type: 'string' } } },
        content: ERROR_JSON_CONTENT,
      },
      InternalError: { description: 'An internal component failed; the response does not expose a stack trace.', content: ERROR_JSON_CONTENT },
      ServiceUnavailable: { description: 'A required component is unavailable or not configured, or governance is shedding load.', content: ERROR_JSON_CONTENT },
    },
  },
});

class HTTPError extends Error {
  /** @param {number} status @param {string} code @param {string} message @param {object} [details] */
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = 'HTTPError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** @param {unknown} value @param {string} name */
function objectOption(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @param {number} minimum */
function integerOption(value, name, minimum) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be a safe integer greater than or equal to ${minimum}`);
  }
}

/** @param {unknown} value */
function jsonReplacer(_key, value) {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (value instanceof Error) return { name: value.name, message: value.message };
  return value;
}

/** @param {unknown} value */
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** @param {unknown} value */
function prometheusNumber(value) {
  if (value === Number.POSITIVE_INFINITY) return '+Inf';
  if (value === Number.NEGATIVE_INFINITY) return '-Inf';
  if (typeof value !== 'number' || Number.isNaN(value)) return 'NaN';
  if (Object.is(value, -0)) return '0';
  return String(value);
}

/** @param {unknown} value */
function prometheusLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

/** @param {string} name @param {Record<string, unknown>} labels */
function metricName(name, labels = {}) {
  const entries = Object.entries(labels);
  if (entries.length === 0) return name;
  return `${name}{${entries.map(([key, value]) => `${key}="${prometheusLabel(value)}"`).join(',')}}`;
}

class PrometheusWriter {
  constructor() {
    this.lines = [];
    this.declared = new Set();
  }

  /** @param {string} name @param {string} type @param {string} help */
  declare(name, type, help) {
    if (this.declared.has(name)) return;
    this.declared.add(name);
    this.lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
  }

  /** @param {string} name @param {string} type @param {string} help @param {unknown} value @param {Record<string, unknown>} [labels] */
  sample(name, type, help, value, labels = {}) {
    this.declare(name, type, help);
    this.lines.push(`${metricName(name, labels)} ${prometheusNumber(value)}`);
  }

  toString() {
    return `${this.lines.join('\n')}\n`;
  }
}

/** @param {string} value */
function decodeBase64(value) {
  if (typeof value !== 'string' || value.length % 4 !== 0
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new HTTPError(400, 'INVALID_BASE64', 'valueBase64 must contain valid padded base64');
  }
  return Buffer.from(value, 'base64');
}

/** @param {string} path */
function normalizePath(path) {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

/** @param {unknown} value @param {string} name */
function queryText(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HTTPError(400, 'INVALID_QUERY', `${name} must be a non-empty string`, { line: 1, col: 1 });
  }
  return value;
}

/** @param {unknown} value @param {string} name */
function timestampOption(value, name) {
  if (value === undefined || value === null) return undefined;
  const timestamp = Number(value);
  if (!Number.isSafeInteger(timestamp)) {
    throw new HTTPError(400, 'INVALID_TIMESTAMP', `${name} must be a safe integer timestamp in milliseconds`);
  }
  return timestamp;
}

/** @param {unknown} value */
function stepOption(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && !/^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    try {
      return parseDuration(value);
    } catch (error) {
      throw new HTTPError(400, 'INVALID_STEP', 'step must be a positive millisecond number or PromQL duration', {
        line: error.line ?? 1,
        col: error.col ?? 1,
      });
    }
  }
  const step = Number(value);
  if (!Number.isFinite(step) || step <= 0) {
    throw new HTTPError(400, 'INVALID_STEP', 'step must be positive');
  }
  return step;
}

/** @param {unknown} cluster */
function raftSnapshot(cluster) {
  if (cluster === null || cluster === undefined) return null;
  for (const method of ['stats', 'status', 'getState', 'snapshot']) {
    if (typeof cluster[method] === 'function') return cluster[method]();
  }
  throw new TypeError('Attached Raft cluster or simulator must expose stats(), status(), getState(), or snapshot()');
}

/** @param {any} component */
function componentStats(component) {
  if (component === null || component === undefined) return null;
  if (typeof component.stats === 'function') return component.stats();
  if (typeof component.getStats === 'function') return component.getStats();
  return null;
}

/** @param {any} store */
function storeReady(store) {
  return store === null || store === undefined || store.closed !== true;
}

/** @param {object} statement @returns {string[]} */
function referencedTables(statement) {
  const tables = new Set();
  const visit = (node, ctes = new Set()) => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, ctes);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (node.type === 'Select') {
      const localCTEs = new Set(ctes);
      for (const cte of node.with?.ctes ?? []) {
        localCTEs.add(cte.name.name.toLocaleLowerCase('en-US'));
      }
      for (const cte of node.with?.ctes ?? []) visit(cte.query, localCTEs);
      visit(node.from, localCTEs);
      for (const join of node.joins) {
        visit(join.table, localCTEs);
        visit(join.condition, localCTEs);
      }
      for (const operation of node.setOperations) visit(operation.query, localCTEs);
      for (const [key, value] of Object.entries(node)) {
        if (!['with', 'from', 'joins', 'setOperations'].includes(key)) visit(value, localCTEs);
      }
      return;
    }
    if (node.type === 'TableRef') {
      const name = tableName(node.name);
      if (node.name.parts.length > 1 || !ctes.has(name.toLocaleLowerCase('en-US'))) tables.add(name);
      return;
    }
    if (['CreateTable', 'DropTable', 'Insert', 'Update', 'Delete'].includes(node.type)) {
      tables.add(tableName(node.table));
      for (const [key, value] of Object.entries(node)) {
        if (key !== 'table') visit(value, ctes);
      }
      return;
    }
    for (const value of Object.values(node)) visit(value, ctes);
  };
  visit(statement);
  return [...tables];
}

/** @param {string} table @returns {string} */
function sqlTableResource(table) {
  const encoded = encodeURIComponent(table)
    .replace(/\*/gu, '%2A')
    .replace(/\?/gu, '%3F');
  return `sql:table:${encoded}`;
}

/** @param {object} statement @returns {{ permission: string, resources: string[] }} */
function sqlAuthorization(statement) {
  let operation = statement;
  while (operation.type === 'Explain') operation = operation.statement;
  return {
    permission: operation.type === 'Select' ? 'sql:query' : 'sql:write',
    resources: referencedTables(statement).map(sqlTableResource),
  };
}

/** @param {string} value @returns {string} */
function redactPaths(value) {
  return value
    .replace(/[A-Za-z]:[\\/][^\s"'<>]*/gu, '[redacted]')
    .replace(/\\\\[^\s"'<>]*/gu, '[redacted]')
    .replace(/(?<![:/])\/[^\s"'<>]*/gu, '[redacted]');
}

/** @param {any} value @param {WeakSet<object>} [seen] @returns {any} */
function redactStats(value, seen = new WeakSet()) {
  if (typeof value === 'string') return isAbsolute(value) ? '[redacted]' : redactPaths(value);
  if (value === null || typeof value !== 'object' || value instanceof Uint8Array || value instanceof Date) {
    return value;
  }
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactStats(item, seen));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactStats(item, seen)]));
  } finally {
    seen.delete(value);
  }
}

/** @param {any} tsdb */
function tsdbReady(tsdb) {
  if (tsdb === null || tsdb === undefined) return true;
  if (typeof tsdb.stats === 'function') return tsdb.stats().closed !== true;
  return tsdb.closed !== true;
}

/**
 * Zero-dependency HTTP/1.1 facade for LSMStore, TSDB, query engines, and Raft.
 * Attached components remain owned by the caller and are not closed by close().
 */
export class HTTPServer {
  /** @param {any} store @param {object} [options] */
  constructor(store, options = {}) {
    if (store !== null && typeof store === 'object' && typeof store.get !== 'function'
      && (Object.hasOwn(store, 'store') || Object.hasOwn(store, 'tsdb')
        || Object.hasOwn(store, 'raft') || Object.hasOwn(store, 'cluster'))) {
      options = store;
      store = options.store ?? null;
    }
    objectOption(options, 'HTTPServer options');
    if (store !== null && store !== undefined && typeof store !== 'object') {
      throw new TypeError('store must be an LSMStore or null');
    }
    this.store = store ?? null;
    this.tsdb = options.tsdb ?? null;
    this.raft = options.raft ?? options.cluster ?? options.simulator ?? null;
    this.options = options;
    this.maxBodyBytes = options.maxBodyBytes ?? options.maxBodySize ?? DEFAULT_MAX_BODY_BYTES;
    integerOption(this.maxBodyBytes, 'maxBodyBytes', 1);
    this.sseIntervalMs = options.sseIntervalMs ?? options.eventsIntervalMs ?? DEFAULT_SSE_INTERVAL_MS;
    this.sseMaxBufferBytes = options.sseMaxBufferBytes ?? DEFAULT_SSE_MAX_BUFFER_BYTES;
    integerOption(this.sseIntervalMs, 'sseIntervalMs', 1);
    integerOption(this.sseMaxBufferBytes, 'sseMaxBufferBytes', 1);
    this.headersTimeout = options.headersTimeout ?? 60_000;
    this.requestTimeout = options.requestTimeout ?? 300_000;
    this.keepAliveTimeout = options.keepAliveTimeout ?? 5000;
    this.connectionsCheckingInterval = options.connectionsCheckingInterval ?? 30_000;
    this.socketTimeout = options.socketTimeout ?? options.idleTimeout ?? 0;
    integerOption(this.headersTimeout, 'headersTimeout', 0);
    integerOption(this.requestTimeout, 'requestTimeout', 0);
    integerOption(this.keepAliveTimeout, 'keepAliveTimeout', 0);
    integerOption(this.connectionsCheckingInterval, 'connectionsCheckingInterval', 1);
    integerOption(this.socketTimeout, 'socketTimeout', 0);
    this.authToken = options.authToken ?? options.bearerToken ?? options.token ?? null;
    if (this.authToken !== null && (typeof this.authToken !== 'string' || this.authToken.length === 0)) {
      throw new TypeError('authToken must be a non-empty string or null');
    }
    this.rbac = options.rbac ?? null;
    if (this.rbac !== null && (typeof this.rbac.verifySession !== 'function'
      || typeof this.rbac.assertAuthorized !== 'function')) {
      throw new TypeError('rbac must expose verifySession() and assertAuthorized()');
    }
    const governance = options.governance ?? null;
    if (governance !== null && typeof governance !== 'object') {
      throw new TypeError('governance must be a Governance instance, options object, or null');
    }
    this.governance = governance !== null && typeof governance.admit !== 'function'
      && typeof governance.check !== 'function' ? new Governance(governance) : governance;
    if (this.governance !== null && typeof this.governance.admit !== 'function'
      && typeof this.governance.check !== 'function') {
      throw new TypeError('governance must expose admit() or check()');
    }
    this.corsOrigin = options.corsOrigin ?? '*';
    http.validateHeaderValue('Access-Control-Allow-Origin', this.corsOrigin);
    this.tlsEnabled = options.tls !== undefined && options.tls !== null;
    this.protocol = this.tlsEnabled ? 'https' : 'http';
    const tlsOptions = this.tlsEnabled ? loadTlsOptions(options.tls) : null;

    this.server = this.tlsEnabled
      ? https.createServer({
          ...tlsOptions,
          handshakeTimeout: this.headersTimeout > 0 ? Math.min(this.headersTimeout, 30_000) : 30_000,
        }, (request, response) => this._accept(request, response))
      : http.createServer((request, response) => this._accept(request, response));
    this.server.headersTimeout = this.headersTimeout;
    this.server.requestTimeout = this.requestTimeout;
    this.server.keepAliveTimeout = this.keepAliveTimeout;
    this.server.connectionsCheckingInterval = this.connectionsCheckingInterval;
    this.server.timeout = this.socketTimeout;
    this.sockets = new Set();
    this.sseClients = new Set();
    this._requests = new Set();
    this._requestCounts = new Map();
    this._latencyBuckets = Array(LATENCY_BUCKETS_SECONDS.length + 1).fill(0);
    this._requestCount = 0;
    this._errorCount = 0;
    this._latencySumSeconds = 0;
    this._latencyMaxSeconds = 0;
    this._inFlight = 0;
    this._listening = false;
    this._closing = false;
    this._closePromise = null;
    this.port = null;
    this.host = null;

    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    this.server.on('error', (error) => {
      if (this._listening) this.emitError?.(error);
    });
    this.server.on('clientError', (_error, socket) => {
      if (!socket.writable) return;
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
  }

  address() {
    return this.server.address();
  }

  /** @param {number} [port] @param {string} [host] */
  async listen(port = 8080, host = '127.0.0.1') {
    if (this._listening) throw new Error('HTTP server is already listening');
    if (this._closing) throw new Error('HTTP server is closed');
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
      throw new RangeError('port must be between 0 and 65535');
    }
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        this.server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.off('error', onError);
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(port, host);
    });
    this._listening = true;
    const address = this.server.address();
    this.port = typeof address === 'object' && address !== null ? address.port : port;
    this.host = host;
    return this;
  }

  /** @param {http.IncomingMessage} request @param {http.ServerResponse} response */
  _accept(request, response) {
    const started = performance.now();
    const context = { route: 'unmatched', governanceFinish: null, recorded: false };
    this._inFlight += 1;
    let recorded = false;
    const record = () => {
      if (recorded) return;
      recorded = true;
      context.recorded = true;
      this._inFlight -= 1;
      try {
        context.governanceFinish?.({ statusCode: response.statusCode });
      } catch (error) {
        this.emitError?.(error);
      }
      this._recordRequest(request.method ?? 'UNKNOWN', context.route, response.statusCode, (performance.now() - started) / 1000);
    };
    response.once('finish', record);
    response.once('close', record);
    response.setHeader('Access-Control-Allow-Origin', this.corsOrigin);
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    response.setHeader('Access-Control-Max-Age', '600');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    const operation = this._handle(request, response, context).catch((error) => {
      if (response.headersSent || response.destroyed) {
        response.destroy();
        return;
      }
      this._sendError(response, error);
    });
    this._requests.add(operation);
    operation.then(
      () => this._requests.delete(operation),
      () => this._requests.delete(operation),
    );
  }

  /** @param {string} method @param {string} route @param {number} status @param {number} durationSeconds */
  _recordRequest(method, route, status, durationSeconds) {
    this._requestCount += 1;
    if (status >= 500) this._errorCount += 1;
    const labels = { method, route, status };
    const key = JSON.stringify(labels);
    this._requestCounts.set(key, (this._requestCounts.get(key) ?? 0) + 1);
    this._latencySumSeconds += durationSeconds;
    this._latencyMaxSeconds = Math.max(this._latencyMaxSeconds, durationSeconds);
    let low = 0;
    let high = LATENCY_BUCKETS_SECONDS.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (durationSeconds <= LATENCY_BUCKETS_SECONDS[middle]) high = middle;
      else low = middle + 1;
    }
    this._latencyBuckets[low] += 1;
  }

  /** @param {http.IncomingMessage} request @param {http.ServerResponse} response @param {{ route: string }} context */
  async _handle(request, response, context) {
    const method = request.method ?? 'GET';
    if (method === 'OPTIONS') {
      response.writeHead(204);
      response.end();
      return;
    }

    let url;
    try {
      url = new URL(request.url ?? '/', `${this.protocol}://${request.headers.host ?? 'localhost'}`);
    } catch {
      throw new HTTPError(400, 'INVALID_URL', 'Malformed request URL');
    }
    const path = normalizePath(url.pathname);
    const kvKey = path.startsWith('/api/v1/kv/') ? path.slice('/api/v1/kv/'.length) : null;
    const allowed = kvKey === null ? ROUTES[path] : ['GET', 'PUT', 'DELETE'];
    if (allowed === undefined) throw new HTTPError(404, 'NOT_FOUND', 'Endpoint not found');
    context.route = kvKey === null ? path : '/api/v1/kv/:key';
    if (!this._authorized(request, path)) {
      response.setHeader('WWW-Authenticate', 'Bearer realm="aegis-db"');
      throw new HTTPError(401, 'UNAUTHORIZED', 'A valid bearer token is required');
    }
    if (!allowed.includes(method)) {
      response.setHeader('Allow', allowed.join(', '));
      throw new HTTPError(405, 'METHOD_NOT_ALLOWED', `Method ${method} is not allowed for this endpoint`);
    }
    if (this.governance !== null && this.governance.shouldGovern?.(path) !== false) {
      const admission = await this._admitGovernance(request, path, kvKey);
      if (!admission.allowed) {
        throw admission.error ?? new RateLimitError('Request rejected by governance', {
          retryAfterMs: admission.retryAfterMs ?? null,
        });
      }
      context.governanceFinish = typeof admission.finish === 'function' ? admission.finish : null;
      if (context.recorded) {
        try {
          context.governanceFinish?.({ statusCode: response.statusCode });
        } catch (error) {
          this.emitError?.(error);
        }
      }
    }

    if (path === '/healthz') {
      this._sendJSON(response, 200, { status: 'ok', healthy: true });
      return;
    }
    if (path === '/openapi.json') {
      this._sendJSON(response, 200, OPENAPI_DOCUMENT);
      return;
    }
    if (path === '/readyz') {
      const ready = !this._closing && storeReady(this.store) && tsdbReady(this.tsdb);
      this._sendJSON(response, ready ? 200 : 503, {
        status: ready ? 'ready' : 'unavailable',
        ready,
      });
      return;
    }
    if (path === '/') {
      await this._serveDashboard(response);
      return;
    }
    if (path === '/metrics') {
      this._sendText(response, 200, this.prometheus(), 'text/plain; version=0.0.4; charset=utf-8');
      return;
    }
    if (path === '/api/v1/stats') {
      this._authorize(request, 'stats:read');
      this._sendJSON(response, 200, this._statsForRequest(request));
      return;
    }
    if (path === '/api/v1/events') {
      this._authorize(request, 'stats:read');
      this._serveEvents(request, response);
      return;
    }
    if (path === '/api/v1/raft/status') {
      if (this.raft === null) throw new HTTPError(503, 'RAFT_NOT_CONFIGURED', 'No Raft cluster or simulator is attached');
      this._sendJSON(response, 200, { status: 'ok', raft: await raftSnapshot(this.raft) });
      return;
    }
    if (kvKey !== null) {
      let key;
      try {
        key = decodeURIComponent(kvKey);
      } catch {
        throw new HTTPError(400, 'INVALID_KEY', 'KV key contains invalid percent encoding');
      }
      if (key.length === 0) throw new HTTPError(400, 'INVALID_KEY', 'KV key must not be empty');
      await this._handleKV(request, response, key);
      return;
    }
    if (path === '/api/v1/kv') {
      await this._scanKV(request, response, url.searchParams);
      return;
    }
    if (path === '/api/v1/sql') {
      this._requireStore();
      const body = await this._readJSON(request);
      objectOption(body, 'SQL request body');
      const query = queryText(body.query, 'query');
      const statement = parse(query);
      this._authorizeSQL(request, statement);
      const result = await this._executeQuery(request, query, 'sql',
        () => new QueryExecutor(this.store).execute(statement, body.params ?? []));
      this._sendJSON(response, 200, result);
      return;
    }
    if (path === '/api/v1/admin/explain') {
      this._requireStore();
      const body = await this._readJSON(request);
      objectOption(body, 'Explain request body');
      const query = queryText(body.query, 'query');
      const parsed = parse(query);
      const statement = parsed.type === 'Explain'
        ? parsed : { type: 'Explain', analyze: false, statement: parsed };
      this._authorizeSQL(request, statement);
      const result = await this._executeQuery(request, query, 'sql-explain',
        () => new QueryExecutor(this.store).execute(statement, body.params ?? []));
      this._sendJSON(response, 200, result);
      return;
    }
    if (path === '/api/v1/promql/query' || path === '/api/v1/promql/query_range') {
      this._requireTSDB();
      this._authorize(request, 'tsdb:query');
      const body = await this._readJSON(request);
      objectOption(body, 'PromQL request body');
      const query = queryText(body.query, 'query');
      const result = await this._executeQuery(request, query, 'promql', async () => {
        const executor = new PromQLExecutor(this.tsdb);
        if (path.endsWith('/query_range')) {
          return executor.executeRange(query, {
            start: timestampOption(body.start ?? body.startTs, 'start'),
            end: timestampOption(body.end ?? body.endTs, 'end'),
            step: stepOption(body.step ?? body.stepMs),
          });
        }
        return executor.executeInstant(query, {
          time: timestampOption(body.time ?? body.timestamp ?? body.ts, 'time'),
        });
      });
      this._sendJSON(response, 200, { status: 'success', data: result });
      return;
    }
    if (path === '/api/v1/tsdb/ingest') {
      this._requireTSDB();
      this._authorize(request, 'tsdb:ingest');
      const body = await this._readJSON(request);
      const records = Array.isArray(body) ? body : body?.samples ?? body?.records ?? body?.batch;
      if (records !== undefined) {
        if (!Array.isArray(records)) throw new HTTPError(400, 'INVALID_INGEST', 'samples must be an array');
        const ingested = await this.tsdb.ingestBatch(records);
        this._sendJSON(response, 201, { status: 'success', ingested });
        return;
      }
      objectOption(body, 'Ingest request body');
      const sample = await this.tsdb.ingest(body.metric, body.labels ?? {}, body.timestamp ?? body.ts, body.value);
      this._sendJSON(response, 201, { status: 'success', ingested: 1, sample });
      return;
    }
    if (path === '/api/v1/admin/flush' || path === '/api/v1/admin/compact') {
      if (request.headers['content-length'] !== '0') await this._discardBody(request);
      if (this.store === null && this.tsdb === null) {
        throw new HTTPError(503, 'STORAGE_NOT_CONFIGURED', 'No LSMStore or TSDB is attached');
      }
      const operation = path.endsWith('/flush') ? 'flush' : 'compact';
      this._authorize(request, 'admin:compact');
      const result = { status: 'success', lsm: null, tsdb: null };
      if (this.store !== null && typeof this.store[operation] === 'function') {
        result.lsm = await this.store[operation]();
      }
      if (this.tsdb !== null && typeof this.tsdb[operation] === 'function') {
        result.tsdb = await this.tsdb[operation]();
      }
      this._sendJSON(response, 200, result);
    }
  }

  /** @param {http.IncomingMessage} request @param {string} query @param {string} engine @param {() => Promise<any>} operation */
  async _executeQuery(request, query, engine, operation) {
    if (this.governance === null || typeof this.governance.recordQuery !== 'function') return operation();
    const started = performance.now();
    let outcome = 'success';
    try {
      return await operation();
    } catch (error) {
      outcome = 'error';
      throw error;
    } finally {
      this.governance.recordQuery({
        query,
        durationMs: performance.now() - started,
        principal: request.aegisSession ?? 'anonymous',
        engine,
        tags: { method: request.method ?? 'UNKNOWN', outcome },
      });
    }
  }

  /** @param {http.IncomingMessage} request @param {string} path @param {string | null} kvKey */
  async _admitGovernance(request, path, kvKey) {
    const session = request.aegisSession ?? null;
    const usage = {};
    if (this.governance.quotas?.needsUsage === true && this.store !== null
      && typeof this.store.stats === 'function') {
      const snapshot = this.store.stats();
      usage.keys = (snapshot.memory?.activeEntries ?? 0) + (snapshot.memory?.immutableEntries ?? 0);
      usage.memoryBytes = snapshot.memory?.totalBytes ?? 0;
      if (kvKey !== null && request.method === 'PUT') {
        let decodedKey = kvKey;
        let malformed = false;
        try {
          decodedKey = decodeURIComponent(kvKey);
        } catch {
          malformed = true;
        }
        const existing = malformed ? null : await this.store.get(decodedKey);
        usage.keysDelta = existing === null ? 1 : 0;
        const contentLength = Number(request.headers['content-length'] ?? 0);
        const newBytes = Number.isSafeInteger(contentLength) && contentLength > 0 ? contentLength : 0;
        usage.memoryDelta = Math.max(0, newBytes - (existing?.byteLength ?? 0)
          + (existing === null ? Buffer.byteLength(decodedKey) : 0));
      }
    }
    const context = {
      tenant: session?.tenantId ?? session?.tenant
        ?? (session === null ? request.headers['x-tenant-id'] : session.sub),
      client: session?.clientId ?? session?.client_id
        ?? (session === null ? request.headers['x-client-id'] ?? request.socket.remoteAddress : session.sub),
      principal: session?.sub ?? 'anonymous',
      session,
      method: request.method,
      path,
      route: path,
      server: this,
      store: this.store,
      tsdb: this.tsdb,
      usage: this.governance.quotas?.needsUsage === true ? usage : undefined,
    };
    const decision = typeof this.governance.admit === 'function'
      ? await this.governance.admit(context) : await this.governance.check(context);
    if (typeof decision === 'boolean') {
      return decision ? { allowed: true } : { allowed: false, retryAfterMs: null };
    }
    if (decision === null || typeof decision !== 'object' || typeof decision.allowed !== 'boolean') {
      throw new TypeError('governance admission must return a boolean or an allowed decision object');
    }
    return decision;
  }

  _requireStore() {
    if (this.store === null) throw new HTTPError(503, 'STORE_NOT_CONFIGURED', 'No LSMStore is attached');
  }

  _requireTSDB() {
    if (this.tsdb === null) throw new HTTPError(503, 'TSDB_NOT_CONFIGURED', 'No TSDB is attached');
  }

  /** @param {http.IncomingMessage} request @param {string} path */
  _authorized(request, path) {
    if (path === '/healthz' || path === '/readyz') return true;
    if (this.authToken === null && this.rbac === null) return true;
    const authorization = request.headers.authorization;
    if (typeof authorization !== 'string') return this.authToken === null && this.rbac === null;
    const match = /^Bearer ([^\s]+)$/i.exec(authorization);
    if (match === null) return false;
    if (this.rbac !== null) {
      try {
        request.aegisSession = this.rbac.verifySession(match[1]);
        return true;
      } catch {
        return false;
      }
    }
    if (this.authToken === null) return true;
    const supplied = createHash('sha256').update(match[1]).digest();
    const expected = createHash('sha256').update(this.authToken).digest();
    return timingSafeEqual(supplied, expected);
  }

  /** @param {http.IncomingMessage} request @param {string} permission @param {string} [key] */
  _authorize(request, permission, key) {
    if (this.rbac !== null) this.rbac.assertAuthorized(request.aegisSession.sub, permission, key);
  }

  /** @param {http.IncomingMessage} request @param {object} statement */
  _authorizeSQL(request, statement) {
    const { permission, resources } = sqlAuthorization(statement);
    if (resources.length === 0) {
      this._authorize(request, permission);
      return;
    }
    for (const resource of resources) this._authorize(request, permission, resource);
  }

  /** @param {http.IncomingMessage} request @returns {boolean} */
  _isWildcardAdmin(request) {
    if (this.rbac === null) return false;
    try {
      this.rbac.assertAuthorized(request.aegisSession.sub, '*');
      return true;
    } catch (error) {
      if (error?.name === 'AuthorizationError') return false;
      throw error;
    }
  }

  /** @param {http.IncomingMessage} request */
  _statsForRequest(request) {
    const snapshot = this.stats();
    return this._isWildcardAdmin(request) ? snapshot : redactStats(snapshot);
  }

  /** @param {http.IncomingMessage} request */
  _readBody(request) {
    const contentLength = request.headers['content-length'];
    if (contentLength !== undefined) {
      const declared = Number(contentLength);
      if (Number.isSafeInteger(declared) && declared > this.maxBodyBytes) {
        request.resume();
        return Promise.reject(new HTTPError(413, 'BODY_TOO_LARGE', `Request body exceeds ${this.maxBodyBytes} bytes`));
      }
    }
    if (request.destroyed && !request.complete) {
      request.resume();
      return Promise.reject(new HTTPError(400, 'REQUEST_ABORTED', 'Request body closed before completion'));
    }
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let settled = false;
      const cleanup = () => {
        request.off('data', onData);
        request.off('end', onEnd);
        request.off('aborted', onAborted);
        request.off('error', onError);
        request.off('close', onClose);
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        request.resume();
        reject(error);
      };
      const onData = (chunk) => {
        size += chunk.length;
        if (size > this.maxBodyBytes) {
          fail(new HTTPError(413, 'BODY_TOO_LARGE', `Request body exceeds ${this.maxBodyBytes} bytes`));
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(Buffer.concat(chunks, size));
      };
      const onAborted = () => fail(new HTTPError(400, 'REQUEST_ABORTED', 'Request body was aborted'));
      const onError = (error) => fail(error);
      const onClose = () => fail(new HTTPError(400, 'REQUEST_ABORTED', 'Request body closed before completion'));
      request.on('data', onData);
      request.once('end', onEnd);
      request.once('aborted', onAborted);
      request.once('error', onError);
      request.once('close', onClose);
    });
  }

  /** @param {http.IncomingMessage} request */
  async _readJSON(request) {
    const body = await this._readBody(request);
    if (body.length === 0) throw new HTTPError(400, 'INVALID_JSON', 'A JSON request body is required');
    try {
      return JSON.parse(body.toString('utf8'));
    } catch (error) {
      throw new HTTPError(400, 'INVALID_JSON', `Invalid JSON request body: ${error.message}`);
    }
  }

  /** @param {http.IncomingMessage} request */
  async _discardBody(request) {
    await this._readBody(request);
  }

  /** @param {http.IncomingMessage} request @param {http.ServerResponse} response @param {string} key */
  async _handleKV(request, response, key) {
    this._requireStore();
    this._authorize(request, request.method === 'GET' ? 'kv:read' : 'kv:write', key);
    if (request.method === 'GET') {
      const value = await this.store.get(key);
      if (value === null) throw new HTTPError(404, 'KEY_NOT_FOUND', `Key not found: ${key}`);
      this._sendJSON(response, 200, {
        key,
        value: value.toString('utf8'),
        valueBase64: value.toString('base64'),
        encoding: 'utf8',
      });
      return;
    }
    if (request.method === 'DELETE') {
      const deleted = (await this.store.get(key)) !== null;
      if (deleted) await this.store.delete(key);
      this._sendJSON(response, 200, { status: 'success', key, deleted });
      return;
    }

    const body = await this._readBody(request);
    const contentType = request.headers['content-type'] ?? '';
    let value;
    if (contentType.toLowerCase().includes('application/json')) {
      let parsed;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch (error) {
        throw new HTTPError(400, 'INVALID_JSON', `Invalid JSON request body: ${error.message}`);
      }
      objectOption(parsed, 'KV request body');
      if (!Object.hasOwn(parsed, 'value') && !Object.hasOwn(parsed, 'valueBase64')) {
        throw new HTTPError(400, 'INVALID_VALUE', 'KV JSON body must contain value or valueBase64');
      }
      if (parsed.encoding === 'base64' || (!Object.hasOwn(parsed, 'value') && Object.hasOwn(parsed, 'valueBase64'))) {
        value = decodeBase64(parsed.valueBase64 ?? parsed.value);
      } else if (typeof parsed.value === 'string') {
        value = Buffer.from(parsed.value);
      } else if (parsed.value === undefined) {
        throw new HTTPError(400, 'INVALID_VALUE', 'KV value must not be undefined');
      } else {
        value = Buffer.from(JSON.stringify(parsed.value, jsonReplacer));
      }
    } else {
      value = body;
    }
    const sequence = await this.store.put(key, value);
    this._sendJSON(response, 200, {
      status: 'success',
      key,
      sequence,
      bytes: value.length,
    });
  }

  /** @param {http.IncomingMessage} request @param {http.ServerResponse} response @param {URLSearchParams} parameters */
  async _scanKV(request, response, parameters) {
    this._requireStore();
    const prefix = parameters.get('prefix') ?? '';
    this._authorize(request, 'kv:read', prefix);
    const rawLimit = parameters.get('limit');
    let limit = DEFAULT_SCAN_LIMIT;
    if (rawLimit !== null) {
      if (!/^\d+$/.test(rawLimit)) throw new HTTPError(400, 'INVALID_LIMIT', 'limit must be a non-negative integer');
      limit = Number(rawLimit);
      if (!Number.isSafeInteger(limit) || limit > MAX_SCAN_LIMIT) {
        throw new HTTPError(400, 'INVALID_LIMIT', `limit must be between 0 and ${MAX_SCAN_LIMIT}`);
      }
    }
    const entries = [];
    if (limit > 0) {
      for await (const [key, value] of this.store.scan(undefined, undefined, { prefix, limit })) {
        entries.push({
          key: key.toString('utf8'),
          value: value.toString('utf8'),
          valueBase64: value.toString('base64'),
        });
      }
    }
    this._sendJSON(response, 200, { entries, items: entries, count: entries.length, prefix, limit });
  }

  /** @param {http.ServerResponse} response */
  async _serveDashboard(response) {
    let dashboard = this.options.dashboard;
    if (dashboard === undefined) {
      dashboard = renderDashboardHtml({ title: this.options.dashboardTitle ?? 'AegisDB · Monitoring' });
    }
    if (typeof dashboard === 'function') dashboard = await dashboard();
    if (typeof dashboard === 'string') {
      response.setHeader('Content-Security-Policy', [
        "default-src 'none'",
        "script-src 'unsafe-inline'",
        "style-src 'unsafe-inline'",
        "connect-src 'self'",
        "img-src 'self' data:",
        "font-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join('; '));
      response.setHeader('Cache-Control', 'no-store');
      this._sendText(response, 200, dashboard, 'text/html; charset=utf-8');
      return;
    }
    this._sendJSON(response, 200, {
      service: 'aegis-db',
      status: 'ok',
      endpoints: [
        'GET /healthz',
        'GET /readyz',
        'GET /openapi.json',
        'GET /api/v1/stats',
        'GET /api/v1/events',
        'GET /metrics',
        'GET|PUT|DELETE /api/v1/kv/:key',
        'POST /api/v1/sql',
        'POST /api/v1/promql/query',
        'POST /api/v1/promql/query_range',
        'POST /api/v1/tsdb/ingest',
      ],
    });
  }

  /** @param {http.IncomingMessage} request @param {http.ServerResponse} response */
  _serveEvents(request, response) {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    try {
      response.write('retry: 1000\n\n');
    } catch {
      response.destroy();
      return;
    }
    const client = { response, timer: null, closed: false };
    const close = () => {
      if (client.closed) return;
      client.closed = true;
      clearInterval(client.timer);
      this.sseClients.delete(client);
      response.off('close', close);
      request.off('aborted', close);
      request.socket.off('close', close);
      if (!response.writableEnded && !response.destroyed) response.end();
    };
    client.close = close;
    this.sseClients.add(client);
    response.once('close', close);
    request.once('aborted', close);
    request.socket.once('close', close);
    const publish = () => {
      if (client.closed || response.destroyed || !response.writable) {
        close();
        return;
      }
      try {
        if ((response.writableLength ?? 0) > this.sseMaxBufferBytes) {
          close();
          response.destroy();
          return;
        }
        const accepted = response.write(`event: metrics\ndata: ${JSON.stringify(this._statsForRequest(request), jsonReplacer)}\n\n`);
        if (!accepted && (response.writableLength ?? 0) > this.sseMaxBufferBytes) {
          close();
          response.destroy();
        }
      } catch {
        close();
      }
    };
    publish();
    if (!client.closed) {
      client.timer = setInterval(publish, this.sseIntervalMs);
      client.timer.unref();
    }
  }

  stats() {
    const memory = process.memoryUsage();
    return {
      timestamp: new Date().toISOString(),
      status: this._closing ? 'closing' : 'ok',
      lsm: componentStats(this.store),
      tsdb: componentStats(this.tsdb),
      raft: this.raft === null ? null : raftSnapshot(this.raft),
      process: {
        pid: process.pid,
        uptimeSeconds: process.uptime(),
        memory: {
          rssBytes: memory.rss,
          heapTotalBytes: memory.heapTotal,
          heapUsedBytes: memory.heapUsed,
          externalBytes: memory.external,
          arrayBuffersBytes: memory.arrayBuffers,
        },
      },
      http: this._httpStats(),
      governance: this.governance?.stats?.() ?? null,
    };
  }

  metricsSnapshot() {
    return this.stats();
  }

  _httpStats() {
    const quantile = (fraction) => {
      if (this._requestCount === 0) return 0;
      const target = Math.max(1, Math.ceil(this._requestCount * fraction));
      let cumulative = 0;
      for (let index = 0; index < this._latencyBuckets.length; index += 1) {
        cumulative += this._latencyBuckets[index];
        if (cumulative >= target) {
          return index < LATENCY_BUCKETS_SECONDS.length
            ? LATENCY_BUCKETS_SECONDS[index] * 1000
            : this._latencyMaxSeconds * 1000;
        }
      }
      return this._latencyMaxSeconds * 1000;
    };
    return {
      requestsTotal: this._requestCount,
      errorsTotal: this._errorCount,
      inFlight: this._inFlight,
      sseConnections: this.sseClients.size,
      latencyMs: {
        count: this._requestCount,
        sum: this._latencySumSeconds * 1000,
        mean: this._requestCount === 0 ? 0 : this._latencySumSeconds * 1000 / this._requestCount,
        max: this._latencyMaxSeconds * 1000,
        p50: quantile(0.5),
        p95: quantile(0.95),
        p99: quantile(0.99),
        buckets: LATENCY_BUCKETS_SECONDS.map((bound, index) => ({
          leMs: bound * 1000,
          count: this._latencyBuckets[index],
        })).concat([{ leMs: null, count: this._latencyBuckets.at(-1) }]),
      },
    };
  }

  prometheus() {
    const writer = new PrometheusWriter();
    const snapshot = this.stats();
    for (const [key, count] of this._requestCounts) {
      writer.sample('aegis_http_requests_total', 'counter', 'Completed HTTP requests.', count, JSON.parse(key));
    }
    if (this._requestCounts.size === 0) writer.declare('aegis_http_requests_total', 'counter', 'Completed HTTP requests.');
    writer.declare('aegis_http_request_duration_seconds', 'histogram', 'HTTP request latency in seconds.');
    let cumulative = 0;
    for (let index = 0; index < LATENCY_BUCKETS_SECONDS.length; index += 1) {
      cumulative += this._latencyBuckets[index];
      writer.lines.push(`${metricName('aegis_http_request_duration_seconds_bucket', { le: LATENCY_BUCKETS_SECONDS[index] })} ${cumulative}`);
    }
    writer.lines.push(`${metricName('aegis_http_request_duration_seconds_bucket', { le: '+Inf' })} ${this._requestCount}`);
    writer.lines.push(`aegis_http_request_duration_seconds_sum ${prometheusNumber(this._latencySumSeconds)}`);
    writer.lines.push(`aegis_http_request_duration_seconds_count ${this._requestCount}`);
    writer.sample('aegis_http_requests_in_flight', 'gauge', 'HTTP requests currently in flight.', this._inFlight);
    writer.sample('aegis_http_errors_total', 'counter', 'HTTP responses with server errors.', this._errorCount);
    writer.sample('aegis_sse_connections', 'gauge', 'Active Server-Sent Events connections.', this.sseClients.size);
    writer.sample('aegis_process_resident_memory_bytes', 'gauge', 'Node.js resident memory in bytes.', snapshot.process.memory.rssBytes);
    writer.sample('aegis_process_uptime_seconds', 'gauge', 'Node.js process uptime in seconds.', snapshot.process.uptimeSeconds);

    const lsm = snapshot.lsm;
    writer.declare('aegis_lsm_level_files', 'gauge', 'SSTable files by LSM level.');
    writer.declare('aegis_lsm_level_bytes', 'gauge', 'SSTable bytes by LSM level.');
    for (const level of lsm?.levels ?? []) {
      writer.lines.push(`${metricName('aegis_lsm_level_files', { level: level.level })} ${finiteNumber(level.fileCount)}`);
      writer.lines.push(`${metricName('aegis_lsm_level_bytes', { level: level.level })} ${finiteNumber(level.bytes)}`);
    }
    writer.sample('aegis_lsm_compactions_total', 'counter', 'Completed LSM compactions.', finiteNumber(lsm?.compaction?.compactionsCompleted));
    writer.sample('aegis_lsm_block_cache_hits_total', 'counter', 'LSM block cache hits.', finiteNumber(lsm?.blockCache?.hits));
    writer.sample('aegis_lsm_block_cache_misses_total', 'counter', 'LSM block cache misses.', finiteNumber(lsm?.blockCache?.misses));
    writer.sample('aegis_tsdb_series', 'gauge', 'Visible TSDB series.', finiteNumber(snapshot.tsdb?.seriesCount));
    writer.sample('aegis_tsdb_samples', 'gauge', 'Visible TSDB samples.', finiteNumber(snapshot.tsdb?.numSamples));
    const exposition = writer.toString();
    return typeof this.governance?.prometheus === 'function'
      ? `${exposition}${this.governance.prometheus()}` : exposition;
  }

  /** @param {http.ServerResponse} response @param {number} status @param {unknown} value */
  _sendJSON(response, status, value) {
    const body = Buffer.from(JSON.stringify(value, jsonReplacer));
    response.writeHead(status, {
      'Content-Type': JSON_CONTENT_TYPE,
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    });
    response.end(body);
  }

  /** @param {http.ServerResponse} response @param {number} status @param {string} body @param {string} contentType */
  _sendText(response, status, body, contentType) {
    const bytes = Buffer.from(body);
    response.writeHead(status, {
      'Content-Type': contentType,
      'Content-Length': bytes.length,
    });
    response.end(bytes);
  }

  /** @param {http.ServerResponse} response @param {unknown} error */
  _sendError(response, error) {
    let status = 500;
    let code = 'INTERNAL_ERROR';
    let message = 'Internal server error';
    let details = {};
    if (error instanceof HTTPError) {
      ({ status, code, message, details } = error);
    } else if (error instanceof GovernanceError || error?.name === 'RateLimitError'
      || error?.name === 'QuotaExceededError' || error?.name === 'CircuitOpenError'
      || error?.name === 'LoadShedError') {
      status = error.status ?? (error.code === 'CIRCUIT_OPEN' || error.code === 'LOAD_SHED' ? 503 : 429);
      code = error.code ?? 'GOVERNANCE_REJECTED';
      message = error.message;
      details = {
        ...(error.details ?? {}),
        retryAfterMs: error.retryAfterMs ?? null,
        retryAfterSeconds: error.retryAfterSeconds ?? null,
      };
      if (error.retryAfterSeconds !== null && error.retryAfterSeconds !== undefined) {
        response.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
    } else if (error instanceof SqlSyntaxError || error?.name === 'SqlSyntaxError') {
      status = 400;
      code = 'SQL_SYNTAX_ERROR';
      message = error.message;
      details = { line: error.line ?? 1, col: error.col ?? error.column ?? 1 };
    } else if (error instanceof PromQLSyntaxError || error?.name === 'PromQLSyntaxError') {
      status = 400;
      code = 'PROMQL_SYNTAX_ERROR';
      message = error.message;
      details = { line: error.line ?? 1, col: error.col ?? 1 };
    } else if (error instanceof QueryExecutionError || error?.name === 'QueryExecutionError') {
      status = 400;
      code = 'SQL_QUERY_ERROR';
      message = error.message;
      details = { line: error.line ?? 1, col: error.col ?? 1 };
    } else if (error instanceof PromQLExecutionError || error?.name === 'PromQLExecutionError') {
      status = 400;
      code = 'PROMQL_QUERY_ERROR';
      message = error.message;
      details = { line: error.line ?? 1, col: error.col ?? 1 };
    } else if (error?.name === 'AuthenticationError') {
      status = 401;
      code = 'UNAUTHORIZED';
      message = error.message;
    } else if (error?.name === 'AuthorizationError') {
      status = 403;
      code = 'PERMISSION_DENIED';
      message = error.message;
      details = { permission: error.permission, ...(error.key === undefined ? {} : { key: error.key }) };
    } else if (error instanceof TypeError || error instanceof RangeError) {
      status = 400;
      code = 'INVALID_REQUEST';
      message = error.message;
    }
    this._sendJSON(response, status, { error: message, code, ...details });
  }

  async close() {
    if (this._closePromise !== null) return this._closePromise;
    this._closing = true;
    this._closePromise = (async () => {
      for (const client of [...this.sseClients]) client.close();
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
      this.server.closeAllConnections();
      if (this.server.listening) {
        await new Promise((resolve, reject) => {
          this.server.close((error) => error ? reject(error) : resolve());
        });
      }
      this._listening = false;
      await Promise.allSettled([...this._requests]);
    })();
    return this._closePromise;
  }
}

/** @param {any} store @param {object} [options] */
export function createHTTPServer(store, options = {}) {
  return new HTTPServer(store, options);
}

export const createHttpServer = createHTTPServer;
export { HTTPServer as HttpServer };
export default HTTPServer;
