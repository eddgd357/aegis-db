import http from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { TelemetryService, TelemetryServiceError } from './telemetry-service.mjs';

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

class HTTPError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** @param {http.ServerResponse} response @param {number} status @param {unknown} value */
function sendJSON(response, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    'Content-Type': JSON_CONTENT_TYPE,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  response.end(body);
}

/** @param {unknown} value @param {string} name @returns {number} */
function queryInteger(value, name) {
  if (!/^-?\d+$/u.test(String(value))) {
    throw new HTTPError(400, 'INVALID_PARAMETER', `${name} must be an integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new HTTPError(400, 'INVALID_PARAMETER', `${name} is outside the supported range`);
  }
  return parsed;
}

/** @param {string | null} value @returns {Record<string, string>} */
function queryLabels(value) {
  if (value === null || value === '') return {};
  try {
    const labels = JSON.parse(value);
    if (labels === null || typeof labels !== 'object' || Array.isArray(labels)) throw new Error('shape');
    return labels;
  } catch {
    throw new HTTPError(400, 'INVALID_PARAMETER', 'labels must be a JSON object');
  }
}

export class TelemetryServer {
  /** @param {TelemetryService} service @param {object} [options] */
  constructor(service, options = {}) {
    if (!(service instanceof TelemetryService)) throw new TypeError('TelemetryServer requires a TelemetryService');
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('TelemetryServer options must be an object');
    }
    this.service = service;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    if (!Number.isSafeInteger(this.maxBodyBytes) || this.maxBodyBytes < 1) {
      throw new RangeError('maxBodyBytes must be a positive safe integer');
    }
    this.server = http.createServer((request, response) => {
      this._handle(request, response).catch((error) => {
        if (response.headersSent || response.destroyed) {
          response.destroy();
          return;
        }
        this._sendError(response, error);
      });
    });
    this.sockets = new Set();
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    this.server.on('clientError', (_error, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
    this.host = null;
    this.port = null;
    this._closing = false;
    this._closePromise = null;
  }

  address() { return this.server.address(); }
  get url() { return `http://${this.host}:${this.port}`; }

  /** @param {number} [port=3001] @param {string} [host='127.0.0.1'] */
  async listen(port = 3001, host = '127.0.0.1') {
    if (this.server.listening) throw new Error('TelemetryServer is already listening');
    if (this._closing) throw new Error('TelemetryServer is closed');
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
      throw new RangeError('port must be between 0 and 65535');
    }
    await new Promise((resolveListen, reject) => {
      const onError = (error) => {
        this.server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.off('error', onError);
        resolveListen();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(port, host);
    });
    this.host = host;
    this.port = this.server.address().port;
    return this;
  }

  /** @param {http.IncomingMessage} request */
  async _readJSON(request) {
    const declared = Number(request.headers['content-length'] ?? 0);
    if (Number.isSafeInteger(declared) && declared > this.maxBodyBytes) {
      request.resume();
      throw new HTTPError(413, 'BODY_TOO_LARGE', `Request body exceeds ${this.maxBodyBytes} bytes`);
    }
    const body = await new Promise((resolveBody, reject) => {
      const chunks = [];
      let bytes = 0;
      let failed = false;
      request.on('data', (chunk) => {
        if (failed) return;
        bytes += chunk.length;
        if (bytes > this.maxBodyBytes) {
          failed = true;
          request.resume();
          reject(new HTTPError(413, 'BODY_TOO_LARGE', `Request body exceeds ${this.maxBodyBytes} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      request.once('end', () => {
        if (!failed) resolveBody(Buffer.concat(chunks, bytes));
      });
      request.once('aborted', () => {
        if (!failed) {
          failed = true;
          reject(new HTTPError(400, 'REQUEST_ABORTED', 'Request body was aborted'));
        }
      });
      request.once('error', (error) => {
        if (!failed) {
          failed = true;
          reject(error);
        }
      });
    });
    if (body.length === 0) throw new HTTPError(400, 'INVALID_JSON', 'A JSON request body is required');
    try {
      return JSON.parse(body.toString('utf8'));
    } catch {
      throw new HTTPError(400, 'INVALID_JSON', 'Request body must contain valid JSON');
    }
  }

  /** @param {string} actual @param {...string} expected */
  _method(actual, ...expected) {
    if (!expected.includes(actual)) {
      throw new HTTPError(405, 'METHOD_NOT_ALLOWED', `Method ${actual} is not allowed; use ${expected.join(' or ')}`);
    }
  }

  /** @param {http.IncomingMessage} request @param {http.ServerResponse} response */
  async _handle(request, response) {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const method = request.method ?? 'GET';
    if (method === 'OPTIONS') {
      response.writeHead(204);
      response.end();
      return;
    }
    let url;
    try {
      url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    } catch {
      throw new HTTPError(400, 'INVALID_URL', 'Malformed request URL');
    }
    const path = url.pathname.length > 1 && url.pathname.endsWith('/')
      ? url.pathname.slice(0, -1) : url.pathname;

    if (path === '/') {
      this._method(method, 'GET');
      sendJSON(response, 200, {
        service: 'aegis-iot-telemetry',
        status: 'ok',
        endpoints: [
          'GET /healthz',
          'POST /api/ingest',
          'GET /api/query',
          'GET /api/alerts',
          'POST /api/maintenance',
        ],
      });
      return;
    }
    if (path === '/healthz') {
      this._method(method, 'GET');
      const healthy = !this._closing && !this.service.closed;
      sendJSON(response, healthy ? 200 : 503, { status: healthy ? 'ok' : 'unavailable', healthy });
      return;
    }
    if (path === '/api/ingest') {
      this._method(method, 'POST');
      const body = await this._readJSON(request);
      const records = Array.isArray(body) ? body : body?.samples;
      if (records !== undefined) {
        if (!Array.isArray(records)) {
          throw new HTTPError(400, 'INVALID_REQUEST', 'samples must be an array');
        }
        const count = await this.service.ingestBatch(records);
        sendJSON(response, 201, { count, alerts: this.service.getAlerts() });
      } else {
        const sample = await this.service.ingest(body);
        sendJSON(response, 201, { sample, alerts: this.service.getAlerts() });
      }
      return;
    }
    if (path === '/api/query' || path === '/api/range' || path === '/api/query/range') {
      this._method(method, 'GET');
      if (!url.searchParams.has('start') || !url.searchParams.has('end')) {
        throw new HTTPError(400, 'INVALID_RANGE', 'start and end query parameters are required');
      }
      const start = queryInteger(url.searchParams.get('start'), 'start');
      const end = queryInteger(url.searchParams.get('end'), 'end');
      const metric = url.searchParams.get('metric');
      if (metric !== null) {
        const series = await this.service.query(metric, queryLabels(url.searchParams.get('labels')), start, end, {
          resolutionMs: url.searchParams.has('resolutionMs')
            ? queryInteger(url.searchParams.get('resolutionMs'), 'resolutionMs') : 0,
          includeRollups: url.searchParams.get('includeRollups') === 'true',
        });
        sendJSON(response, 200, { series, count: series.length, start, end });
      } else {
        const expression = url.searchParams.get('query') ?? url.searchParams.get('expression');
        if (expression === null || expression.length === 0) {
          throw new HTTPError(400, 'INVALID_QUERY', 'query or metric is required');
        }
        const result = await this.service.queryRange(expression, {
          start,
          end,
          step: url.searchParams.has('step')
            ? queryInteger(url.searchParams.get('step'), 'step') : undefined,
        });
        sendJSON(response, 200, result);
      }
      return;
    }
    if (path === '/api/alerts') {
      this._method(method, 'GET');
      const alerts = await this.service.evaluateAlerts({
        time: url.searchParams.has('time')
          ? queryInteger(url.searchParams.get('time'), 'time') : this.service.now(),
      });
      sendJSON(response, 200, {
        alerts,
        count: alerts.length,
        firing: alerts.filter((alert) => alert.firing).length,
      });
      return;
    }
    if (path === '/api/alerts/evaluate') {
      this._method(method, 'POST');
      const body = await this._readJSON(request);
      const alerts = await this.service.evaluateAlerts(body ?? {});
      sendJSON(response, 200, { alerts, firing: alerts.filter((alert) => alert.firing).length });
      return;
    }
    if (path === '/api/maintenance' || path === '/api/rollups') {
      this._method(method, 'POST');
      const body = await this._readJSON(request);
      if (path === '/api/rollups') {
        sendJSON(response, 200, { rollups: await this.service.runRollups(body ?? {}) });
      } else {
        sendJSON(response, 200, await this.service.maintain(body ?? {}));
      }
      return;
    }
    if (path === '/api/retention') {
      this._method(method, 'POST');
      const body = await this._readJSON(request);
      sendJSON(response, 200, { pruned: await this.service.pruneRetention(body ?? {}) });
      return;
    }
    if (path === '/api/stats') {
      this._method(method, 'GET');
      sendJSON(response, 200, await this.service.stats());
      return;
    }
    throw new HTTPError(404, 'NOT_FOUND', 'Endpoint not found');
  }

  /** @param {http.ServerResponse} response @param {unknown} error */
  _sendError(response, error) {
    let status = 500;
    let code = 'INTERNAL_ERROR';
    let message = 'Internal server error';
    if (error instanceof HTTPError || error instanceof TelemetryServiceError) {
      status = error.status;
      code = error.code;
      message = error.message;
    } else if (error instanceof TypeError || error instanceof RangeError || error?.name === 'PromQLExecutionError') {
      status = 400;
      code = 'INVALID_REQUEST';
      message = error.message;
    }
    sendJSON(response, status, { error: message, code });
  }

  async close() {
    if (this._closePromise !== null) return this._closePromise;
    this._closing = true;
    this._closePromise = (async () => {
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
      this.server.closeAllConnections();
      if (this.server.listening) {
        await new Promise((resolveClose, reject) => {
          this.server.close((error) => error ? reject(error) : resolveClose());
        });
      }
    })();
    return this._closePromise;
  }
}

/** @param {TelemetryService} service @param {object} [options] */
export function createTelemetryServer(service, options = {}) {
  return new TelemetryServer(service, options);
}

/** @param {object} [options] */
export async function startTelemetryServer(options = {}) {
  const service = await TelemetryService.open(options.directory ?? options.dataDir ?? './iot-data', options.service);
  let server;
  try {
    server = new TelemetryServer(service, options.server);
    await server.listen(options.port ?? 3001, options.host ?? '127.0.0.1');
  } catch (error) {
    await service.close();
    throw error;
  }
  return {
    service,
    server,
    async close() {
      await server.close();
      await service.close();
    },
  };
}

async function main() {
  const demo = await startTelemetryServer({
    directory: process.env.IOT_DATA_DIR ?? './iot-data',
    port: process.env.PORT === undefined ? 3001 : Number(process.env.PORT),
    host: process.env.HOST ?? '127.0.0.1',
  });
  console.log(`AegisDB IoT telemetry listening at ${demo.server.url}`);
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; closing IoT telemetry demo`);
    try {
      await demo.close();
      process.exitCode = 0;
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

export default TelemetryServer;
