// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import net from 'node:net';

import {
  FLAG_CANCEL,
  FLAG_COMPRESSED,
  FLAG_ERROR,
  FLAG_RESPONSE,
  FrameDecoder,
  MIN_FRAME_SIZE,
  OPCODES,
  OP_AUTH,
  OP_BATCH,
  OP_KV,
  OP_PING,
  OP_SCAN,
  OP_STATS,
  RPCError,
  RPCProtocolError,
  encodeFrame,
  payloadBytes,
} from './protocol.mjs';

export const KV_GET = 1;
export const KV_PUT = 2;
export const KV_DELETE = 3;
export const KV_OPERATIONS = Object.freeze({ GET: KV_GET, PUT: KV_PUT, DELETE: KV_DELETE });

const EMPTY = Buffer.alloc(0);
const PONG = Buffer.from('PONG');
const MAX_SCAN_LIMIT = 0xffffffff;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_FRAME_TIMEOUT_MS = 30_000;

export class RPCServerError extends RPCError {
  /** @param {string} message @param {string} [code] */
  constructor(message, code = 'ERR_RPC_SERVER') {
    super(message, { code });
  }
}

export class RPCRequestError extends RPCServerError {
  /** @param {string} message @param {string} [code] */
  constructor(message, code = 'BAD_REQUEST') {
    super(message, code);
  }
}

/** @param {unknown} operation @returns {number} */
export function resolveOpCode(operation) {
  if (typeof operation === 'string') {
    if (/^\d+$/u.test(operation)) operation = Number(operation);
    else {
      const opCode = OPCODES[operation.toUpperCase()];
      if (opCode === undefined) throw new RangeError(`Unknown RPC operation: ${operation}`);
      return opCode;
    }
  }
  if (!Number.isSafeInteger(operation) || operation < 0 || operation > 0xffff) {
    throw new RangeError('RPC opCode must be an integer between 0 and 65535');
  }
  return operation;
}

/** @param {unknown} value @param {string} name @returns {Buffer} */
function binary(value, name) {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new RPCRequestError(`${name} must be a string, Buffer, or Uint8Array`);
}

class PayloadReader {
  /** @param {Buffer} payload */
  constructor(payload) {
    this.payload = payload;
    this.offset = 0;
  }

  /** @param {number} length */
  bytes(length) {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.payload.length - this.offset) {
      throw new RPCRequestError('Truncated or invalid RPC payload');
    }
    const value = this.payload.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  u8() {
    return this.bytes(1)[0];
  }

  u32() {
    return this.bytes(4).readUInt32BE(0);
  }

  field() {
    return this.bytes(this.u32());
  }

  done() {
    if (this.offset !== this.payload.length) {
      throw new RPCRequestError('Unexpected trailing bytes in RPC payload');
    }
  }
}

/** @param {number} sequence */
export function encodeSequence(sequence) {
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new RPCServerError('Store returned an invalid commit sequence', 'INVALID_STORE_RESPONSE');
  }
  const output = Buffer.allocUnsafe(8);
  output.writeBigUInt64BE(BigInt(sequence));
  return output;
}

/** @param {Uint8Array} payload */
export function decodeSequence(payload) {
  const reader = new PayloadReader(payloadBytes(payload));
  if (reader.bytes(8).length !== 8) throw new RPCRequestError('Invalid sequence response');
  reader.done();
  const sequence = Number(Buffer.from(payloadBytes(payload)).readBigUInt64BE(0));
  if (!Number.isSafeInteger(sequence)) {
    throw new RPCProtocolError('RPC sequence exceeds JavaScript safe integer range');
  }
  return sequence;
}

/** @param {number} operation @param {Uint8Array | string} key @param {Uint8Array | string} [value] */
export function encodeKVRequest(operation, key, value) {
  if (![KV_GET, KV_PUT, KV_DELETE].includes(operation)) {
    throw new RangeError('Unknown KV operation');
  }
  const keyBytes = binary(key, 'key');
  const valueBytes = operation === KV_PUT ? binary(value, 'value') : EMPTY;
  const output = Buffer.allocUnsafe(1 + 4 + keyBytes.length
    + (operation === KV_PUT ? 4 + valueBytes.length : 0));
  output[0] = operation;
  output.writeUInt32BE(keyBytes.length, 1);
  keyBytes.copy(output, 5);
  if (operation === KV_PUT) {
    output.writeUInt32BE(valueBytes.length, 5 + keyBytes.length);
    valueBytes.copy(output, 9 + keyBytes.length);
  }
  return output;
}

/** @param {readonly { type: 'put' | 'delete', key: Uint8Array | string,
 *   value?: Uint8Array | string }[]} operations */
export function encodeBatchRequest(operations) {
  if (!Array.isArray(operations) || operations.length > 0xffffffff) {
    throw new RangeError('Batch operations must be an array with at most 2^32-1 entries');
  }
  const encoded = operations.map((operation) => {
    if (operation?.type !== 'put' && operation?.type !== 'delete') {
      throw new RPCRequestError('Batch operation type must be put or delete');
    }
    const request = encodeKVRequest(
      operation.type === 'put' ? KV_PUT : KV_DELETE,
      operation.key,
      operation.value,
    );
    return request;
  });
  const parts = [Buffer.allocUnsafe(4)];
  parts[0].writeUInt32BE(encoded.length, 0);
  for (const request of encoded) parts.push(request);
  return Buffer.concat(parts);
}

/** @param {Uint8Array | string | { startKey?: Uint8Array | string,
 *   endKey?: Uint8Array | string, prefix?: Uint8Array | string, limit?: number,
 *   reverse?: boolean, inclusiveStart?: boolean, inclusiveEnd?: boolean }} [startKey]
 * @param {Uint8Array | string} [endKey]
 * @param {{ startKey?: Uint8Array | string, endKey?: Uint8Array | string,
 *   prefix?: Uint8Array | string, limit?: number, reverse?: boolean,
 *   inclusiveStart?: boolean, inclusiveEnd?: boolean }} [options]
 */
export function encodeScanRequest(startKey, endKey, options = {}) {
  if (startKey !== null && typeof startKey === 'object' && !(startKey instanceof Uint8Array)) {
    options = startKey;
    startKey = options.startKey;
    endKey = options.endKey;
  }
  options ??= {};
  const prefix = options.prefix;
  const start = startKey === undefined || startKey === null ? null : binary(startKey, 'startKey');
  const end = endKey === undefined || endKey === null ? null : binary(endKey, 'endKey');
  const prefixBytes = prefix === undefined || prefix === null ? null : binary(prefix, 'prefix');
  if (prefixBytes !== null && (start !== null || end !== null)) {
    throw new RPCRequestError('prefix cannot be combined with explicit scan boundaries');
  }
  const limit = options.limit ?? MAX_SCAN_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_SCAN_LIMIT) {
    throw new RangeError('Scan limit must be an integer between 0 and 4294967295');
  }
  const reverse = options.reverse ?? false;
  const inclusiveStart = options.inclusiveStart ?? true;
  const inclusiveEnd = options.inclusiveEnd ?? false;
  for (const [name, value] of Object.entries({ reverse, inclusiveStart, inclusiveEnd })) {
    if (typeof value !== 'boolean') throw new TypeError(`${name} must be a boolean`);
  }
  let flags = 0;
  if (start !== null) flags |= 0x01;
  if (end !== null) flags |= 0x02;
  if (reverse) flags |= 0x04;
  if (inclusiveStart) flags |= 0x08;
  if (inclusiveEnd) flags |= 0x10;
  if (prefixBytes !== null) flags |= 0x20;
  const fields = [start, end, prefixBytes].filter((value) => value !== null);
  const output = Buffer.allocUnsafe(5 + fields.reduce((total, value) => total + 4 + value.length, 0));
  output[0] = flags;
  output.writeUInt32BE(limit, 1);
  let offset = 5;
  for (const value of fields) {
    output.writeUInt32BE(value.length, offset);
    value.copy(output, offset + 4);
    offset += 4 + value.length;
  }
  return output;
}

/** @param {readonly (readonly [Uint8Array, Uint8Array])[]} entries */
export function encodeScanResponse(entries) {
  const parts = [Buffer.allocUnsafe(4)];
  parts[0].writeUInt32BE(entries.length);
  for (const [key, value] of entries) {
    const keyBytes = binary(key, 'scan key');
    const valueBytes = binary(value, 'scan value');
    const lengths = Buffer.allocUnsafe(8);
    lengths.writeUInt32BE(keyBytes.length, 0);
    lengths.writeUInt32BE(valueBytes.length, 4);
    parts.push(lengths, keyBytes, valueBytes);
  }
  return Buffer.concat(parts);
}

/** @param {Uint8Array} payload */
export function decodeScanResponse(payload) {
  const reader = new PayloadReader(payloadBytes(payload));
  const count = reader.u32();
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const keyLength = reader.u32();
    const valueLength = reader.u32();
    const key = Buffer.from(reader.bytes(keyLength));
    const value = Buffer.from(reader.bytes(valueLength));
    entries.push([key, value]);
  }
  reader.done();
  return entries;
}

/** @param {unknown} error */
export function encodeErrorPayload(error) {
  const code = typeof error?.code === 'string' && /^[A-Z0-9_]+$/u.test(error.code)
    ? error.code
    : 'INTERNAL_ERROR';
  const message = error instanceof Error ? error.message : String(error);
  return Buffer.from(JSON.stringify({ code, message }), 'utf8');
}

/** @param {Uint8Array} payload */
export function decodeErrorPayload(payload) {
  try {
    const value = JSON.parse(payloadBytes(payload).toString('utf8'));
    if (typeof value?.code === 'string' && typeof value?.message === 'string') return value;
  } catch {
  }
  return { code: 'REMOTE_ERROR', message: payloadBytes(payload).toString('utf8') };
}

/** @param {number} value @param {string} name @param {number} minimum */
function integerOption(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be a safe integer of at least ${minimum}`);
  }
  return value;
}

/**
 * Multiplexed binary TCP RPC server. The supplied store remains owned by the
 * caller and is not closed by close().
 */
export class RPCServer {
  /** @param {import('../storage/lsm-store.mjs').LSMStore | object} store
   * @param {object} [options] */
  constructor(store, options = {}) {
    if (store?.store && typeof store.get !== 'function') {
      options = store;
      store = store.store;
    }
    for (const method of ['get', 'put', 'delete', 'writeBatch', 'scan', 'stats']) {
      if (typeof store?.[method] !== 'function') {
        throw new TypeError('RPCServer requires an open LSMStore');
      }
    }
    this.store = store;
    this.options = options;
    this.rbac = options.rbac ?? null;
    if (this.rbac !== null && (typeof this.rbac.verifySession !== 'function'
      || typeof this.rbac.authenticate !== 'function' || typeof this.rbac.assertAuthorized !== 'function')) {
      throw new TypeError('rbac must expose verifySession(), authenticate(), and assertAuthorized()');
    }
    this.maxFrameSize = integerOption(options.maxFrameSize ?? 16 * 1024 * 1024,
      'maxFrameSize', MIN_FRAME_SIZE);
    this.maxInFlight = integerOption(options.maxInFlight ?? 1024, 'maxInFlight', 1);
    this.maxWriteBufferBytes = integerOption(
      options.maxWriteBufferBytes ?? this.maxFrameSize,
      'maxWriteBufferBytes',
      1,
    );
    this.gracefulTimeout = integerOption(options.gracefulTimeout ?? 5000, 'gracefulTimeout');
    this.idleTimeout = integerOption(
      options.idleTimeout ?? options.socketTimeout ?? DEFAULT_IDLE_TIMEOUT_MS,
      'idleTimeout',
    );
    this.frameTimeout = integerOption(
      options.frameTimeout ?? DEFAULT_FRAME_TIMEOUT_MS,
      'frameTimeout',
    );
    this.compressResponses = options.compressResponses ?? false;
    if (typeof this.compressResponses !== 'boolean') {
      throw new TypeError('compressResponses must be a boolean');
    }
    this.clients = new Set();
    this.handlers = new Map();
    this._nextClientId = 1;
    this._listening = false;
    this._closing = false;
    this._closePromise = null;
    this.port = null;
    this.host = null;
    this.metrics = {
      connections: 0,
      requests: 0,
      responses: 0,
      errors: 0,
      cancelled: 0,
      bytesRead: 0,
      bytesWritten: 0,
    };

    this.registerHandler(OP_KV, this._kv.bind(this));
    this.registerHandler(OP_BATCH, this._batch.bind(this));
    this.registerHandler(OP_SCAN, this._scan.bind(this));
    this.registerHandler(OP_PING, async (payload) => payload.length === 0 ? PONG : payload);
    this.registerHandler(OP_STATS, async (payload) => {
      new PayloadReader(payload).done();
      return Buffer.from(JSON.stringify({ ...this.store.stats(), rpc: this.stats() }), 'utf8');
    });
    this.registerHandler(OP_AUTH, this._auth.bind(this));
    for (const [operation, handler] of Object.entries(options.handlers ?? {})) {
      this.registerHandler(operation, handler);
    }

    this.server = net.createServer({
      highWaterMark: options.socketHighWaterMark ?? 64 * 1024,
    }, (socket) => this._accept(socket));
    this.server.on('error', (error) => {
      if (this._listening) this.onError?.(error);
    });
  }

  address() {
    return this.server.address();
  }

  stats() {
    let inFlight = 0;
    for (const client of this.clients) inFlight += client.inflight.size;
    return {
      ...this.metrics,
      listening: this._listening,
      closing: this._closing,
      clients: this.clients.size,
      inFlight,
    };
  }

  /** @param {number | string} operation @param {(payload: Buffer, context: object) => unknown} handler */
  registerHandler(operation, handler) {
    if (typeof handler !== 'function') throw new TypeError('RPC handler must be a function');
    this.handlers.set(resolveOpCode(operation), handler);
    return this;
  }

  unregisterHandler(operation) {
    return this.handlers.delete(resolveOpCode(operation));
  }

  /** @param {number} [port] @param {string} [host] */
  async listen(port = 0, host = '127.0.0.1') {
    if (this._listening) throw new RPCServerError('RPC server is already listening');
    if (this._closing) throw new RPCServerError('RPC server is closed', 'SERVER_CLOSED');
    integerOption(port, 'port');
    if (port > 65535) throw new RangeError('port must be between 0 and 65535');
    if (typeof host !== 'string' || host.length === 0) {
      throw new TypeError('host must be a non-empty string');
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

  _accept(socket) {
    if (this._closing) {
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    const client = {
      id: this._nextClientId++,
      socket,
      decoder: new FrameDecoder({
        maxFrameSize: this.maxFrameSize,
        maxPayloadSize: this.options.maxPayloadSize,
      }),
      inflight: new Map(),
      session: null,
      token: null,
      frameTimer: null,
      writeBlocked: false,
      ending: false,
      idlePromise: Promise.resolve(),
      idleResolve: null,
    };
    this.clients.add(client);
    this.metrics.connections += 1;
    if (this.idleTimeout > 0) socket.setTimeout(this.idleTimeout);
    socket.on('timeout', () => socket.destroy());
    socket.on('data', (chunk) => this._receive(client, chunk));
    socket.on('drain', () => {
      client.writeBlocked = false;
      this._maybeResume(client);
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearTimeout(client.frameTimer);
      client.frameTimer = null;
      this.clients.delete(client);
      for (const record of client.inflight.values()) record.controller.abort();
      client.inflight.clear();
      client.idleResolve?.();
    });
  }

  _maybeResume(client) {
    if (!client.writeBlocked && !client.ending && !this._closing
      && client.inflight.size < this.maxInFlight && !client.socket.destroyed) {
      client.socket.resume();
    }
  }

  _updateFrameTimer(client) {
    if (client.ending || client.socket.destroyed) return;
    if (client.decoder.bufferedBytes === 0 || this.frameTimeout === 0) {
      clearTimeout(client.frameTimer);
      client.frameTimer = null;
      return;
    }
    if (client.frameTimer !== null) return;
    client.frameTimer = setTimeout(() => {
      client.frameTimer = null;
      this._protocolFailure(client, new RPCProtocolError('RPC frame assembly timed out'));
    }, this.frameTimeout);
    client.frameTimer.unref();
  }

  _protocolFailure(client, error) {
    if (client.ending || client.socket.destroyed) return;
    client.ending = true;
    clearTimeout(client.frameTimer);
    client.frameTimer = null;
    this.metrics.errors += 1;
    client.socket.end(encodeFrame({
      streamId: 0,
      opCode: 0,
      flags: FLAG_RESPONSE | FLAG_ERROR,
      payload: encodeErrorPayload(error),
    }));
  }

  _receive(client, chunk) {
    if (client.ending || this._closing || client.socket.destroyed) return;
    this.metrics.bytesRead += chunk.length;
    let frames;
    try {
      frames = client.decoder.push(chunk);
    } catch (error) {
      this._protocolFailure(client, error);
      return;
    }
    this._updateFrameTimer(client);
    for (const frame of frames) {
      if (client.ending || this._closing) break;
      if ((frame.flags & FLAG_RESPONSE) !== 0) {
        this._protocolFailure(client, new RPCProtocolError('Client frames cannot be responses'));
        break;
      }
      if ((frame.flags & FLAG_CANCEL) !== 0) {
        const record = client.inflight.get(frame.streamId);
        if (record !== undefined) {
          record.cancelled = true;
          record.controller.abort();
          client.inflight.delete(frame.streamId);
          this.metrics.cancelled += 1;
          if (client.inflight.size === 0) client.idleResolve?.();
          this._maybeResume(client);
        }
        continue;
      }
      if (client.inflight.has(frame.streamId)) {
        this._protocolFailure(client, new RPCProtocolError(
          `Duplicate in-flight RPC stream ID: ${frame.streamId}`,
        ));
        break;
      }
      if (client.inflight.size >= this.maxInFlight) {
        this._send(client, frame, encodeErrorPayload(
          new RPCRequestError('Too many in-flight requests', 'SERVER_BUSY'),
        ), true);
        continue;
      }
      this._dispatch(client, frame);
    }
  }

  _dispatch(client, frame) {
    const controller = new AbortController();
    const record = { controller, cancelled: false };
    client.inflight.set(frame.streamId, record);
    if (client.inflight.size === 1) {
      client.idlePromise = new Promise((resolve) => { client.idleResolve = resolve; });
    }
    if (client.inflight.size >= this.maxInFlight) client.socket.pause();
    this.metrics.requests += 1;
    (async () => {
      try {
        const handler = this.handlers.get(frame.opCode);
        if (handler === undefined) {
          throw new RPCRequestError(`Unknown RPC opCode: ${frame.opCode}`, 'UNKNOWN_OPCODE');
        }
        if (this.rbac !== null && frame.opCode !== OP_AUTH) this._assertAuthenticated(client);
        const result = await handler(frame.payload, {
          server: this,
          client,
          clientId: client.id,
          socket: client.socket,
          streamId: frame.streamId,
          opCode: frame.opCode,
          signal: controller.signal,
        });
        if (record.cancelled || controller.signal.aborted || client.socket.destroyed) return;
        this._send(client, frame, payloadBytes(result));
      } catch (error) {
        if (!record.cancelled && !client.socket.destroyed) {
          this._send(client, frame, encodeErrorPayload(error), true);
        }
      } finally {
        if (client.inflight.get(frame.streamId) === record) {
          client.inflight.delete(frame.streamId);
        }
        if (client.inflight.size === 0) client.idleResolve?.();
        this._maybeResume(client);
      }
    })().catch((error) => this._protocolFailure(client, error));
  }

  _send(client, request, payload, error = false) {
    if (client.socket.destroyed || !client.socket.writable) return;
    const output = encodeFrame({
      streamId: request.streamId,
      opCode: request.opCode,
      flags: FLAG_RESPONSE | (error ? FLAG_ERROR : 0),
      payload,
      compress: this.compressResponses || request.compressed,
      maxFrameSize: this.maxFrameSize,
    });
    if (client.socket.writableLength + output.length > this.maxWriteBufferBytes) {
      client.ending = true;
      clearTimeout(client.frameTimer);
      client.frameTimer = null;
      this.metrics.errors += 1;
      client.socket.destroy();
      return;
    }
    this.metrics.bytesWritten += output.length;
    if (error) this.metrics.errors += 1;
    else this.metrics.responses += 1;
    if (!client.socket.write(output)) {
      client.writeBlocked = true;
      client.socket.pause();
    }
  }

  _assertAuthenticated(client) {
    if (this.rbac === null) return;
    try {
      client.session = client.token === null ? null : this.rbac.verifySession(client.token);
    } catch {
      client.session = null;
      client.token = null;
    }
    if (client.session === null) {
      throw new RPCRequestError('Authentication required', 'AUTHENTICATION_FAILED');
    }
  }

  _authorize(context, permission, key) {
    if (this.rbac === null) return;
    try {
      this.rbac.assertAuthorized(context.client.session.sub, permission, key);
    } catch (error) {
      throw new RPCRequestError(error.message, 'PERMISSION_DENIED');
    }
  }

  async _auth(payload, context) {
    if (this.rbac === null) throw new RPCRequestError('Authentication is not configured', 'AUTH_NOT_CONFIGURED');
    const text = payload.toString('utf8');
    let credentials;
    try {
      credentials = text.startsWith('{') ? JSON.parse(text) : { token: text };
    } catch {
      throw new RPCRequestError('Invalid authentication payload', 'AUTHENTICATION_FAILED');
    }
    try {
      const token = credentials.token
        ?? await this.rbac.authenticate(credentials.username, credentials.password);
      const session = this.rbac.verifySession(token);
      if (credentials.username !== undefined && session.sub !== credentials.username) {
        throw new Error('Session subject does not match username');
      }
      context.client.session = session;
      context.client.token = token;
      return Buffer.from('OK');
    } catch (error) {
      throw new RPCRequestError(error.message, 'AUTHENTICATION_FAILED');
    }
  }

  async _kv(payload, context) {
    const reader = new PayloadReader(payload);
    const operation = reader.u8();
    const key = reader.field();
    const value = operation === KV_PUT ? reader.field() : null;
    reader.done();
    this._authorize(context, operation === KV_GET ? 'kv:read' : 'kv:write', key.toString('utf8'));
    switch (operation) {
      case KV_GET: {
        const result = await this.store.get(key);
        if (result === null) return Buffer.from([0]);
        const bytes = binary(result, 'store value');
        const length = Buffer.allocUnsafe(5);
        length[0] = 1;
        length.writeUInt32BE(bytes.length, 1);
        return Buffer.concat([length, bytes]);
      }
      case KV_PUT:
        return encodeSequence(await this.store.put(key, value));
      case KV_DELETE:
        return encodeSequence(await this.store.delete(key));
      default:
        throw new RPCRequestError(`Unknown KV operation: ${operation}`);
    }
  }

  async _batch(payload, context) {
    const reader = new PayloadReader(payload);
    const count = reader.u32();
    const operations = [];
    for (let index = 0; index < count; index += 1) {
      const operation = reader.u8();
      const key = reader.field();
      if (operation === KV_PUT) {
        operations.push({ type: 'put', key, value: reader.field() });
      } else if (operation === KV_DELETE) {
        operations.push({ type: 'delete', key });
      } else {
        throw new RPCRequestError(`Unknown batch operation: ${operation}`);
      }
    }
    reader.done();
    for (const operation of operations) {
      this._authorize(context, 'kv:write', operation.key.toString('utf8'));
    }
    return encodeSequence(await this.store.writeBatch(operations));
  }

  async _scan(payload, context) {
    const reader = new PayloadReader(payload);
    const flags = reader.u8();
    if ((flags & ~0x3f) !== 0) throw new RPCRequestError('Invalid scan flags');
    const limit = reader.u32();
    const startKey = (flags & 0x01) !== 0 ? reader.field() : undefined;
    const endKey = (flags & 0x02) !== 0 ? reader.field() : undefined;
    const prefix = (flags & 0x20) !== 0 ? reader.field() : undefined;
    reader.done();
    this._authorize(context, 'kv:read', '*');
    const entries = [];
    const maximumBytes = this.maxFrameSize - MIN_FRAME_SIZE;
    let responseBytes = 4;
    for await (const entry of this.store.scan(startKey, endKey, {
      reverse: (flags & 0x04) !== 0,
      inclusiveStart: (flags & 0x08) !== 0,
      inclusiveEnd: (flags & 0x10) !== 0,
      prefix,
      limit,
    })) {
      responseBytes += 12 + entry[0].byteLength + entry[1].byteLength;
      if (responseBytes > maximumBytes) {
        throw new RPCRequestError('RPC scan response exceeds the frame limit', 'RESPONSE_TOO_LARGE');
      }
      entries.push(entry);
    }
    return encodeScanResponse(entries);
  }

  async _closeClient(client) {
    if (client.socket.destroyed) return;
    let timer = null;
    if (client.inflight.size > 0) {
      await Promise.race([
        client.idlePromise,
        new Promise((resolve) => {
          timer = setTimeout(() => {
            for (const record of client.inflight.values()) record.controller.abort();
            client.socket.destroy();
            resolve();
          }, this.gracefulTimeout);
        }),
      ]);
      clearTimeout(timer);
    }
    if (client.socket.destroyed) return;
    await new Promise((resolve) => {
      client.socket.once('close', resolve);
      client.ending = true;
      client.socket.end();
    });
  }

  async close() {
    if (this._closePromise !== null) return this._closePromise;
    this._closing = true;
    this._closePromise = (async () => {
      const listening = this._listening && this.server.listening;
      this._listening = false;
      const stopped = listening
        ? new Promise((resolve, reject) => {
          this.server.close((error) => error ? reject(error) : resolve());
        })
        : Promise.resolve();
      await Promise.all([...this.clients].map((client) => this._closeClient(client)));
      await stopped;
    })();
    return this._closePromise;
  }
}

/** @param {import('../storage/lsm-store.mjs').LSMStore} store @param {object} [options] */
export function createRPCServer(store, options = {}) {
  return new RPCServer(store, options);
}

export { RPCServer as RpcServer };
export default RPCServer;
