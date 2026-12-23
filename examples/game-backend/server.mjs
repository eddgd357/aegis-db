import http from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { GameService, GameServiceError } from './game-service.mjs';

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

/** @param {unknown} value @param {number} [max=100] @returns {number} */
function limit(value, max = 100) {
  if (value === null || value === undefined || value === '') return 10;
  if (!/^\d+$/u.test(String(value))) throw new HTTPError(400, 'INVALID_LIMIT', 'limit must be an integer');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > max) {
    throw new HTTPError(400, 'INVALID_LIMIT', `limit must be between 0 and ${max}`);
  }
  return parsed;
}

/** @param {unknown} value @param {string} name @returns {number} */
function queryInteger(value, name) {
  if (!/^\d+$/u.test(String(value))) {
    throw new HTTPError(400, 'INVALID_PARAMETER', `${name} must be a non-negative integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new HTTPError(400, 'INVALID_PARAMETER', `${name} is outside the supported range`);
  }
  return parsed;
}

/** @param {string} value @returns {string} */
function pathId(value) {
  try {
    const decoded = decodeURIComponent(value);
    if (decoded.length === 0) throw new Error('empty');
    return decoded;
  } catch {
    throw new HTTPError(400, 'INVALID_ID', 'Path ID has invalid percent encoding');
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

export class GameServer {
  /** @param {GameService} service @param {object} [options] */
  constructor(service, options = {}) {
    if (!(service instanceof GameService)) throw new TypeError('GameServer requires a GameService');
    this.service = service;
    const auth = options.auth ?? false;
    this.authRequired = auth !== false && auth !== null
      && (typeof auth !== 'object' || (auth.required ?? auth.enabled ?? true));
    this.rbac = null;
    if (this.authRequired) {
      this.rbac = typeof auth?.assertTokenAuthorized === 'function'
        ? auth
        : auth?.rbac ?? options.rbac ?? service.engine?.rbac ?? null;
      if (typeof this.rbac?.assertTokenAuthorized !== 'function') {
        throw new TypeError('GameServer auth requires an RBAC instance');
      }
    }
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
    this._closePromise = null;
    this._closing = false;
  }

  address() { return this.server.address(); }
  get url() { return `http://${this.host}:${this.port}`; }

  /** @param {number} [port=3000] @param {string} [host='127.0.0.1'] */
  async listen(port = 3000, host = '127.0.0.1') {
    if (this.server.listening) throw new Error('GameServer is already listening');
    if (this._closing) throw new Error('GameServer is closed');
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

  /** @param {http.IncomingMessage} request @param {string} permission */
  _authorize(request, permission) {
    if (!this.authRequired) return;
    const authorization = request.headers.authorization;
    const match = typeof authorization === 'string' ? /^Bearer ([^\s]+)$/i.exec(authorization) : null;
    if (match === null) throw new HTTPError(401, 'UNAUTHORIZED', 'A valid bearer token is required');
    request.aegisSession = this.rbac.verifySession(match[1]);
    this.rbac.assertAuthorized(request.aegisSession.sub, permission);
  }

  /** @param {http.IncomingMessage} request @param {http.ServerResponse} response */
  async _handle(request, response) {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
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
        service: 'aegis-game-backend',
        status: 'ok',
        endpoints: [
          'GET /healthz',
          'POST /api/players',
          'GET /api/players/:id',
          'POST /api/players/:id/score',
          'POST /api/trades',
          'POST /api/trades/swap',
          'GET /api/leaderboard?limit=10',
          'POST /api/guilds',
          'POST /api/guilds/:id/members',
          'GET /api/guilds/:id',
          'POST /api/friends',
          'GET /api/players/:id/friends',
          'POST /api/telemetry',
          'POST /api/players/:id/heartbeat',
          'GET /api/telemetry',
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
    if (path === '/api/players') {
      this._method(method, 'POST');
      this._authorize(request, 'game:write');
      const body = await this._readJSON(request);
      const player = await this.service.createPlayer(body);
      sendJSON(response, 201, { player });
      return;
    }
    if (path === '/api/trades/swap') {
      this._method(method, 'POST');
      this._authorize(request, 'game:trade');
      const body = await this._readJSON(request);
      const from = body?.from ?? body?.fromPlayerId ?? body?.senderId ?? body?.playerA;
      const to = body?.to ?? body?.toPlayerId ?? body?.recipientId ?? body?.playerB;
      const fromOffer = body?.fromOffer ?? body?.offerA;
      const toOffer = body?.toOffer ?? body?.offerB;
      const result = await this.service.swap(from, to, fromOffer, toOffer, {
        idempotencyKey: request.headers['idempotency-key'] ?? body?.idempotencyKey,
      });
      sendJSON(response, 200, { swap: result, trade: result });
      return;
    }
    if (path === '/api/trades') {
      this._method(method, 'POST');
      this._authorize(request, 'game:trade');
      const body = await this._readJSON(request);
      const from = body?.from ?? body?.fromPlayerId ?? body?.senderId;
      const to = body?.to ?? body?.toPlayerId ?? body?.recipientId;
      const idempotencyKey = request.headers['idempotency-key'] ?? body?.idempotencyKey;
      const fromOffer = body?.fromOffer ?? body?.offerA;
      const toOffer = body?.toOffer ?? body?.offerB;
      if (fromOffer !== undefined || toOffer !== undefined) {
        const result = await this.service.swap(from, to, fromOffer, toOffer, { idempotencyKey });
        sendJSON(response, 200, { trade: result, swap: result });
        return;
      }
      const result = await this.service.trade(from, to, {
        gold: body?.gold ?? body?.goldAmount,
        items: body?.items,
        item: body?.item,
        itemId: body?.itemId,
        quantity: body?.quantity,
      }, { idempotencyKey });
      sendJSON(response, 200, { trade: result });
      return;
    }
    if (path === '/api/leaderboard') {
      this._method(method, 'GET');
      this._authorize(request, 'game:read');
      const entries = await this.service.leaderboard({
        limit: limit(url.searchParams.get('limit')),
        offset: url.searchParams.has('offset') ? queryInteger(url.searchParams.get('offset'), 'offset') : 0,
      });
      sendJSON(response, 200, { leaderboard: entries, entries, count: entries.length });
      return;
    }
    if (path === '/api/guilds') {
      this._method(method, 'POST');
      this._authorize(request, 'game:write');
      const body = await this._readJSON(request);
      const guild = await this.service.createGuild(body);
      sendJSON(response, 201, { guild });
      return;
    }
    if (path === '/api/friends') {
      this._method(method, 'POST');
      this._authorize(request, 'game:write');
      const body = await this._readJSON(request);
      const result = await this.service.addFriend(
        body?.playerId ?? body?.from,
        body?.friendId ?? body?.to,
      );
      sendJSON(response, 201, result);
      return;
    }
    if (path === '/api/telemetry') {
      if (method === 'GET') {
        this._authorize(request, 'game:read');
        const options = {
          windowMs: url.searchParams.has('windowMs')
            ? queryInteger(url.searchParams.get('windowMs'), 'windowMs') : undefined,
          end: url.searchParams.has('end') ? queryInteger(url.searchParams.get('end'), 'end') : undefined,
        };
        sendJSON(response, 200, await this.service.getTelemetry(options));
        return;
      }
      this._method(method, 'POST');
      this._authorize(request, 'game:write');
      const body = await this._readJSON(request);
      const sample = await this.service.recordTelemetry(body?.playerId, {
        latencyMs: body?.latencyMs,
        online: body?.online,
        timestamp: body?.timestamp,
      });
      sendJSON(response, 201, { sample });
      return;
    }

    let match = /^\/api\/players\/([^/]+)\/heartbeat$/u.exec(path);
    if (match !== null) {
      this._method(method, 'POST');
      this._authorize(request, 'game:write');
      const playerId = pathId(match[1]);
      const body = await this._readJSON(request);
      const sample = await this.service.heartbeat(playerId, {
        latencyMs: body?.latencyMs,
        timestamp: body?.timestamp,
      });
      sendJSON(response, 200, { heartbeat: sample, sample });
      return;
    }
    match = /^\/api\/players\/([^/]+)\/friends$/u.exec(path);
    if (match !== null) {
      this._method(method, 'GET');
      this._authorize(request, 'game:read');
      const playerId = pathId(match[1]);
      const friends = await this.service.getFriends(playerId);
      sendJSON(response, 200, { playerId, friends, count: friends.length });
      return;
    }
    match = /^\/api\/players\/([^/]+)\/score$/u.exec(path);
    if (match !== null) {
      this._method(method, 'POST');
      this._authorize(request, 'game:write');
      const playerId = pathId(match[1]);
      const body = await this._readJSON(request);
      const player = body?.delta === undefined
        ? await this.service.setScore(playerId, body?.score)
        : await this.service.addScore(playerId, body.delta);
      sendJSON(response, 200, { player });
      return;
    }
    match = /^\/api\/players\/([^/]+)$/u.exec(path);
    if (match !== null) {
      const playerId = pathId(match[1]);
      if (method === 'GET') {
        this._authorize(request, 'game:read');
        sendJSON(response, 200, { player: await this.service.requirePlayer(playerId) });
        return;
      }
      this._method(method, 'PUT');
      this._authorize(request, 'game:write');
      const body = await this._readJSON(request);
      const player = await this.service.createPlayer(playerId, { ...body, id: playerId });
      sendJSON(response, 201, { player });
      return;
    }
    match = /^\/api\/guilds\/([^/]+)\/members$/u.exec(path);
    if (match !== null) {
      this._method(method, 'POST');
      this._authorize(request, 'game:write');
      const guildId = pathId(match[1]);
      const body = await this._readJSON(request);
      const guild = await this.service.joinGuild(guildId, body?.playerId);
      sendJSON(response, 200, { guild });
      return;
    }
    match = /^\/api\/guilds\/([^/]+)$/u.exec(path);
    if (match !== null) {
      this._method(method, 'GET');
      this._authorize(request, 'game:read');
      const guild = await this.service.getGuild(pathId(match[1]));
      if (guild === null) throw new GameServiceError('GUILD_NOT_FOUND', 'Guild not found', 404);
      sendJSON(response, 200, { guild });
      return;
    }
    throw new HTTPError(404, 'NOT_FOUND', 'Endpoint not found');
  }

  /** @param {http.ServerResponse} response @param {unknown} error */
  _sendError(response, error) {
    let status = 500;
    let code = 'INTERNAL_ERROR';
    let message = 'Internal server error';
    if (error instanceof HTTPError || error instanceof GameServiceError) {
      status = error.status;
      code = error.code;
      message = error.message;
    } else if (error?.name === 'AuthenticationError' || error?.name === 'TokenError') {
      status = 401;
      code = 'UNAUTHORIZED';
      message = error.message;
    } else if (error?.name === 'AuthorizationError') {
      status = 403;
      code = 'PERMISSION_DENIED';
      message = error.message;
    } else if (error instanceof TypeError || error instanceof RangeError) {
      status = 400;
      code = 'INVALID_REQUEST';
      message = error.message;
    } else if (error?.name === 'WriteConflictError') {
      status = 409;
      code = 'TRANSACTION_CONFLICT';
      message = 'The trade conflicted too many times; retry the request';
    }
    if (status === 401) response.setHeader('WWW-Authenticate', 'Bearer realm="aegis-game-backend"');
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

/** @param {GameService} service @param {object} [options] */
export function createGameServer(service, options = {}) {
  return new GameServer(service, options);
}

/** @param {object} [options] */
export async function startGameServer(options = {}) {
  const service = await GameService.open(options.directory ?? options.dataDir ?? './game-data', options.service);
  let server;
  try {
    server = new GameServer(service, {
      ...options.server,
      auth: options.auth ?? options.server?.auth,
    });
    await server.listen(options.port ?? 3000, options.host ?? '127.0.0.1');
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
  const requireAuth = process.env.REQUIRE_AUTH === '1';
  const demo = await startGameServer({
    directory: process.env.GAME_DATA_DIR ?? './game-data',
    port: process.env.PORT === undefined ? 3000 : Number(process.env.PORT),
    host: process.env.HOST ?? '127.0.0.1',
    service: {
      rbac: requireAuth ? { tokenSecret: process.env.GAME_TOKEN_SECRET } : false,
    },
    server: { auth: requireAuth },
  });
  console.log(`AegisDB game backend listening at ${demo.server.url}`);
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; closing game backend`);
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
