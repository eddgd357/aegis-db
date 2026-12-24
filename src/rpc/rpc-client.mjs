// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import net from 'node:net';

import {
  FLAG_CANCEL,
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
import {
  KV_DELETE,
  KV_GET,
  KV_PUT,
  decodeErrorPayload,
  decodeScanResponse,
  decodeSequence,
  encodeBatchRequest,
  encodeKVRequest,
  encodeScanRequest,
  resolveOpCode,
} from './rpc-server.mjs';

export class RPCClientError extends RPCError {
  /** @param {string} message @param {{ code?: string, cause?: unknown }} [options] */
  constructor(message, options = {}) {
    super(message, options);
  }
}

export class RPCConnectionError extends RPCClientError {
  /** @param {string} message @param {{ cause?: unknown }} [options] */
  constructor(message, options = {}) {
    super(message, { ...options, code: 'ERR_RPC_CONNECTION' });
    this.retryable = true;
  }
}

export class RPCTimeoutError extends RPCClientError {
  /** @param {number} streamId @param {number} timeout */
  constructor(streamId, timeout) {
    super(`RPC request ${streamId} timed out after ${timeout} ms`, { code: 'ERR_RPC_TIMEOUT' });
    this.streamId = streamId;
    this.timeout = timeout;
    this.retryable = false;
  }
}

export class RPCClientClosedError extends RPCClientError {
  constructor() {
    super('RPC client is closed', { code: 'ERR_RPC_CLIENT_CLOSED' });
    this.retryable = false;
  }
}

export class RPCCircuitOpenError extends RPCClientError {
  /** @param {number} retryAfter */
  constructor(retryAfter) {
    super('RPC circuit breaker is open', { code: 'ERR_RPC_CIRCUIT_OPEN' });
    this.retryAfter = retryAfter;
    this.retryable = false;
  }
}

export class RPCRemoteError extends RPCClientError {
  /** @param {string} message @param {string} remoteCode @param {number} streamId @param {number} opCode */
  constructor(message, remoteCode, streamId, opCode) {
    super(message, { code: 'ERR_RPC_REMOTE' });
    this.remoteCode = remoteCode;
    this.streamId = streamId;
    this.opCode = opCode;
    this.retryable = false;
  }
}

/** @param {unknown} value @param {string} name @param {number} minimum */
function integerOption(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be a safe integer of at least ${minimum}`);
  }
  return value;
}

/** @param {number} milliseconds @param {AbortSignal} [signal] */
function abortError(signal) {
  const error = new RPCClientError('RPC request was aborted', { code: 'ABORT_ERR' });
  error.name = 'AbortError';
  error.reason = signal?.reason;
  return error;
}

class RPCConnection {
  /** @param {RPCClient} client @param {number} index */
  constructor(client, index) {
    this.client = client;
    this.index = index;
    this.socket = null;
    this.connected = false;
    this.decoder = new FrameDecoder({
      maxFrameSize: client.maxFrameSize,
      maxPayloadSize: client.maxPayloadSize,
    });
    this.pending = new Map();
    this.nextStreamId = 1;
    this.authenticated = false;
    this.connectPromise = null;
  }

  get inFlight() {
    return this.pending.size;
  }

  async connect() {
    if (this.client.closed) throw new RPCClientClosedError();
    if (this.connected && this.socket !== null && !this.socket.destroyed) return this;
    if (this.connectPromise !== null) return this.connectPromise;
    const socket = net.createConnection({
      port: this.client.port,
      host: this.client.host,
      highWaterMark: this.client.socketHighWaterMark,
    });
    this.socket = socket;
    this.decoder.reset();
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._receive(socket, chunk));
    let connecting = true;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy(new RPCConnectionError(
          `RPC connection timed out after ${this.client.connectTimeout} ms`,
        ));
      }, this.client.connectTimeout);
      socket.once('connect', () => {
        clearTimeout(timer);
        connecting = false;
        this.connected = true;
        resolve(this);
      });
      socket.on('error', (error) => {
        const wrapped = error instanceof RPCConnectionError
          ? error
          : new RPCConnectionError(`RPC connection failed: ${error.message}`, { cause: error });
        if (connecting) {
          clearTimeout(timer);
          reject(wrapped);
        } else {
          this._drop(wrapped, socket);
        }
      });
      socket.on('close', () => {
        clearTimeout(timer);
        const error = new RPCConnectionError('RPC connection closed');
        if (connecting) reject(error);
        this._drop(error, socket);
      });
    });
    this.connectPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.connectPromise === promise) this.connectPromise = null;
      if (!this.connected && this.socket === socket) this.socket = null;
    }
  }

  _drop(error, socket = this.socket) {
    if (socket !== null && this.socket !== socket) return;
    this.connected = false;
    this.authenticated = false;
    this.socket = null;
    this.decoder.reset();
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const record of pending) this._settle(record, error);
  }

  _receive(socket, chunk) {
    if (this.socket !== socket) return;
    let frames;
    try {
      frames = this.decoder.push(chunk);
    } catch (error) {
      const socket = this.socket;
      this._drop(error);
      socket?.destroy();
      return;
    }
    for (const frame of frames) {
      const record = this.pending.get(frame.streamId);
      if (record === undefined) continue;
      if ((frame.flags & FLAG_RESPONSE) === 0 || frame.opCode !== record.opCode) {
        const error = new RPCProtocolError('Invalid RPC response frame');
        const socket = this.socket;
        this._drop(error);
        socket?.destroy();
        return;
      }
      this.pending.delete(frame.streamId);
      if ((frame.flags & FLAG_ERROR) !== 0) {
        const remote = decodeErrorPayload(frame.payload);
        this._settle(record, new RPCRemoteError(
          remote.message,
          remote.code,
          frame.streamId,
          frame.opCode,
        ));
      } else {
        this._settle(record, null, frame.payload);
      }
    }
  }

  _streamId() {
    for (let attempts = 0; attempts < 0xffffffff; attempts += 1) {
      const id = this.nextStreamId;
      this.nextStreamId = id === 0xffffffff ? 1 : id + 1;
      if (!this.pending.has(id)) return id;
    }
    throw new RPCClientError('No RPC stream IDs are available', { code: 'ERR_RPC_STREAMS_EXHAUSTED' });
  }

  /** @param {number} opCode @param {Buffer} payload @param {object} options */
  request(opCode, payload, options) {
    if (!this.connected || this.socket === null || this.socket.destroyed) {
      return Promise.reject(new RPCConnectionError('RPC socket is not connected'));
    }
    const streamId = this._streamId();
    return new Promise((resolve, reject) => {
      const record = {
        streamId,
        opCode,
        resolve,
        reject,
        timer: null,
        signal: options.signal,
        onAbort: null,
        settled: false,
      };
      this.pending.set(streamId, record);
      if (options.signal !== undefined) {
        if (options.signal.aborted) {
          this.pending.delete(streamId);
          this._settle(record, abortError(options.signal));
          return;
        }
        record.onAbort = () => {
          if (!this.pending.delete(streamId)) return;
          this._cancel(streamId, opCode);
          this._settle(record, abortError(options.signal));
        };
        options.signal.addEventListener('abort', record.onAbort, { once: true });
      }
      if (options.timeout > 0) {
        record.timer = setTimeout(() => {
          if (!this.pending.delete(streamId)) return;
          this._cancel(streamId, opCode);
          this._settle(record, new RPCTimeoutError(streamId, options.timeout));
        }, options.timeout);
      }
      try {
        const frame = encodeFrame({
          streamId,
          opCode,
          payload,
          compress: options.compress,
          maxFrameSize: this.client.maxFrameSize,
        });
        this.socket.write(frame);
      } catch (error) {
        this.pending.delete(streamId);
        this._settle(record, error);
      }
    });
  }

  _cancel(streamId, opCode) {
    if (!this.connected || this.socket === null || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame({
        streamId,
        opCode,
        flags: FLAG_CANCEL,
        payload: Buffer.alloc(0),
        maxFrameSize: this.client.maxFrameSize,
      }));
    } catch {
    }
  }

  _settle(record, error, value) {
    if (record.settled) return;
    record.settled = true;
    clearTimeout(record.timer);
    if (record.onAbort !== null) record.signal.removeEventListener('abort', record.onAbort);
    if (error !== null && error !== undefined) record.reject(error);
    else record.resolve(value);
  }

  async close(error = new RPCClientClosedError()) {
    const socket = this.socket;
    this._drop(error);
    if (socket !== null && !socket.destroyed) socket.destroy();
  }
}

/**
 * Pooled multiplexed RPC client. Network failures are retried with exponential
 * backoff; response errors and timed-out requests are never replayed.
 */
export class RPCClient {
  /** @param {object | number | string} [options] @param {number | string | object} [port]
   * @param {object} [extra] */
  constructor(options = {}, port, extra = {}) {
    if (typeof options === 'number') options = { ...extra, port: options, host: port };
    else if (typeof options === 'string') options = { ...extra, host: options, port };
    else if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('RPC client options must be an object');
    }
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 0;
    if (typeof this.host !== 'string' || this.host.length === 0) {
      throw new TypeError('host must be a non-empty string');
    }
    integerOption(this.port, 'port');
    if (this.port > 65535) throw new RangeError('port must be between 0 and 65535');
    this.poolSize = integerOption(options.poolSize ?? options.connections ?? 4, 'poolSize', 1);
    this.requestTimeout = integerOption(options.requestTimeout ?? options.timeout ?? 5000,
      'requestTimeout');
    this.connectTimeout = integerOption(options.connectTimeout ?? 1000, 'connectTimeout', 1);
    this.retries = integerOption(options.retries ?? 3, 'retries');
    this.retryDelay = integerOption(options.retryDelay ?? options.backoff ?? 50, 'retryDelay');
    this.maxRetryDelay = integerOption(options.maxRetryDelay ?? 1000, 'maxRetryDelay');
    this.failureThreshold = integerOption(
      options.failureThreshold ?? options.circuitThreshold ?? 5,
      'failureThreshold',
      1,
    );
    this.circuitResetTimeout = integerOption(
      options.circuitResetTimeout ?? options.circuitReset ?? 1000,
      'circuitResetTimeout',
      1,
    );
    this.maxFrameSize = integerOption(options.maxFrameSize ?? 16 * 1024 * 1024,
      'maxFrameSize', MIN_FRAME_SIZE);
    this.maxPayloadSize = options.maxPayloadSize;
    this.socketHighWaterMark = integerOption(options.socketHighWaterMark ?? 64 * 1024,
      'socketHighWaterMark', 1);
    this.compress = options.compress ?? false;
    this.jitter = options.jitter ?? 0;
    this.authToken = options.authToken ?? options.token ?? null;
    if (this.authToken !== null && (typeof this.authToken !== 'string' || this.authToken.length === 0)) {
      throw new TypeError('authToken must be a non-empty string or null');
    }
    if (typeof this.compress !== 'boolean') throw new TypeError('compress must be a boolean');
    if (typeof this.jitter !== 'number' || this.jitter < 0 || this.jitter > 1) {
      throw new RangeError('jitter must be a number between 0 and 1');
    }
    this.random = typeof options.random === 'function' ? options.random : Math.random;
    this.connections = Array.from({ length: this.poolSize }, (_, index) => new RPCConnection(this, index));
    this._nextConnection = 0;
    this._closed = false;
    this._closePromise = null;
    this._retryWaiters = new Set();
    this._circuitState = 'closed';
    this._circuitFailures = 0;
    this._circuitOpenedAt = 0;
    this._halfOpen = false;
  }

  get closed() {
    return this._closed;
  }

  get circuitState() {
    return this._circuitState;
  }

  get inFlight() {
    return this.connections.reduce((total, connection) => total + connection.inFlight, 0);
  }

  _selectConnection() {
    let selected = this.connections[this._nextConnection];
    this._nextConnection = (this._nextConnection + 1) % this.poolSize;
    for (const connection of this.connections) {
      if (connection.inFlight < selected.inFlight
        || (connection.inFlight === selected.inFlight && connection.connected && !selected.connected)) {
        selected = connection;
      }
    }
    return selected;
  }

  _checkCircuit() {
    if (this._closed) throw new RPCClientClosedError();
    if (this._circuitState === 'closed') return;
    const elapsed = Date.now() - this._circuitOpenedAt;
    if (this._circuitState === 'open' && elapsed >= this.circuitResetTimeout) {
      this._circuitState = 'half-open';
      this._halfOpen = false;
    }
    if (this._circuitState === 'half-open') {
      if (this._halfOpen) throw new RPCCircuitOpenError(0);
      this._halfOpen = true;
      return;
    }
    throw new RPCCircuitOpenError(Math.max(0, this.circuitResetTimeout - elapsed));
  }

  _requestSucceeded() {
    this._circuitState = 'closed';
    this._circuitFailures = 0;
    this._halfOpen = false;
  }

  _requestFailed() {
    if (this._circuitState === 'half-open') {
      this._circuitState = 'open';
      this._circuitOpenedAt = Date.now();
      this._halfOpen = false;
      return;
    }
    this._circuitFailures += 1;
    if (this._circuitFailures >= this.failureThreshold) {
      this._circuitState = 'open';
      this._circuitOpenedAt = Date.now();
    }
  }

  _releaseHalfOpenProbe() {
    if (this._circuitState === 'half-open') this._halfOpen = false;
  }

  /** @param {number} attempt @param {AbortSignal} [signal] */
  _backoff(attempt, signal) {
    if (this.retryDelay === 0) return Promise.resolve();
    const exponential = Math.min(this.maxRetryDelay, this.retryDelay * (2 ** attempt));
    const delay = Math.max(0, Math.round(exponential * (1 - this.jitter * this.random())));
    if (delay === 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = { timer: null, reject: null, cleanup: null };
      const onAbort = () => {
        cleanup();
        reject(abortError(signal));
      };
      const cleanup = () => {
        clearTimeout(waiter.timer);
        this._retryWaiters.delete(waiter);
        signal?.removeEventListener('abort', onAbort);
      };
      waiter.reject = (error) => {
        cleanup();
        reject(error);
      };
      waiter.cleanup = cleanup;
      waiter.timer = setTimeout(() => {
        cleanup();
        resolve();
      }, delay);
      this._retryWaiters.add(waiter);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async _authenticateConnection(connection) {
    if (this.authToken === null || connection.authenticated) return;
    await connection.request(OP_AUTH, Buffer.from(this.authToken), {
      timeout: this.requestTimeout,
      retries: 0,
      compress: false,
    });
    connection.authenticated = true;
  }

  async connect() {
    this._checkCircuit();
    const connection = this._selectConnection();
    let lastError;
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      try {
        this._checkCircuit();
        await connection.connect();
        await this._authenticateConnection(connection);
        this._requestSucceeded();
        return this;
      } catch (error) {
        if (this._closed) throw new RPCClientClosedError();
        if (!(error instanceof RPCConnectionError)) throw error;
        lastError = error;
        this._requestFailed();
        if (attempt === this.retries) break;
        await this._backoff(attempt);
      }
    }
    throw lastError;
  }

  /**
   * Sends a raw operation and resolves with its binary response payload.
   * @param {number | string} operation
   * @param {Uint8Array | string} [payload]
   * @param {{ timeout?: number, retries?: number, retry?: boolean | number,
   *   signal?: AbortSignal, compress?: boolean } | number} [options]
   * @returns {Promise<Buffer>}
   */
  async request(operation, payload = Buffer.alloc(0), options = {}) {
    if (typeof options === 'number') options = { timeout: options };
    const opCode = resolveOpCode(operation);
    const bytes = payloadBytes(payload);
    if (options === null || typeof options !== 'object') {
      throw new TypeError('RPC request options must be an object or timeout number');
    }
    const timeout = integerOption(options.timeout ?? this.requestTimeout, 'timeout');
    const retries = integerOption(
      typeof options.retry === 'number'
        ? options.retry
        : options.retries ?? (options.retry === false ? 0 : this.retries),
      'retries',
    );
    const compress = options.compress ?? this.compress;
    if (typeof compress !== 'boolean') throw new TypeError('compress must be a boolean');
    if (options.signal?.aborted) throw abortError(options.signal);
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        this._checkCircuit();
        const connection = this._selectConnection();
        await connection.connect();
        if (opCode !== OP_AUTH) await this._authenticateConnection(connection);
        const result = await connection.request(opCode, bytes, {
          timeout,
          retries,
          signal: options.signal,
          compress,
        });
        this._requestSucceeded();
        return result;
      } catch (error) {
        if (this._closed) throw new RPCClientClosedError();
        if (error instanceof RPCClientClosedError) throw error;
        if (error instanceof RPCRemoteError) {
          this._requestSucceeded();
          throw error;
        }
        if (error instanceof RPCCircuitOpenError) throw error;
        if (error instanceof RPCProtocolError || error?.name === 'AbortError') {
          this._releaseHalfOpenProbe();
          throw error;
        }
        if (!(error instanceof RPCConnectionError) && !(error instanceof RPCTimeoutError)) {
          this._releaseHalfOpenProbe();
          throw error;
        }
        lastError = error;
        this._requestFailed();
        if (error instanceof RPCTimeoutError || attempt === retries) break;
        await this._backoff(attempt, options.signal);
      }
    }
    throw lastError;
  }

  call(operation, payload, options) {
    return this.request(operation, payload, options);
  }

  async authenticate(token) {
    if (typeof token !== 'string' || token.length === 0) {
      throw new TypeError('token must be a non-empty string');
    }
    await this.request(OP_AUTH, Buffer.from(token));
    this.authToken = token;
    for (const connection of this.connections) connection.authenticated = false;
    return this;
  }

  async get(key, options) {
    const payload = await this.request(OP_KV, encodeKVRequest(KV_GET, key), options);
    if (payload.length === 1 && payload[0] === 0) return null;
    if (payload.length < 5 || payload[0] !== 1) {
      throw new RPCProtocolError('Invalid KV get response');
    }
    const length = payload.readUInt32BE(1);
    if (length !== payload.length - 5) throw new RPCProtocolError('Invalid KV value length');
    return Buffer.from(payload.subarray(5));
  }

  async put(key, value, options) {
    return decodeSequence(await this.request(
      OP_KV,
      encodeKVRequest(KV_PUT, key, value),
      options,
    ));
  }

  set(key, value, options) {
    return this.put(key, value, options);
  }

  async delete(key, options) {
    return decodeSequence(await this.request(OP_KV, encodeKVRequest(KV_DELETE, key), options));
  }

  async batch(operations, options) {
    return decodeSequence(await this.request(OP_BATCH, encodeBatchRequest(operations), options));
  }

  writeBatch(operations, options) {
    return this.batch(operations, options);
  }

  async scan(startKey, endKey, options = {}) {
    if (startKey !== null && typeof startKey === 'object' && !(startKey instanceof Uint8Array)) {
      options = startKey;
      startKey = options.startKey;
      endKey = options.endKey;
    }
    const { request: requestOptions, ...scanOptions } = options ?? {};
    return decodeScanResponse(await this.request(
      OP_SCAN,
      encodeScanRequest(startKey, endKey, scanOptions),
      requestOptions,
    ));
  }

  async *scanIterator(startKey, endKey, options = {}) {
    const entries = await this.scan(startKey, endKey, options);
    yield* entries;
  }

  async ping(value = Buffer.alloc(0), options) {
    return this.request(OP_PING, value, options);
  }

  async stats(options) {
    const payload = await this.request(OP_STATS, Buffer.alloc(0), options);
    try {
      return JSON.parse(payload.toString('utf8'));
    } catch (error) {
      throw new RPCProtocolError('Invalid STATS response', { cause: error });
    }
  }

  async close() {
    if (this._closePromise !== null) return this._closePromise;
    this._closed = true;
    this._closePromise = (async () => {
      const error = new RPCClientClosedError();
      for (const waiter of [...this._retryWaiters]) waiter.reject(error);
      await Promise.all(this.connections.map((connection) => connection.close(error)));
    })();
    return this._closePromise;
  }
}

/** @param {object} [options] */
export async function connectRPC(options = {}) {
  const client = new RPCClient(options);
  try {
    return await client.connect();
  } catch (error) {
    await client.close();
    throw error;
  }
}

export function createRPCClient(options = {}, port, extra) {
  return new RPCClient(options, port, extra);
}

export {
  RPCClient as RpcClient,
  RPCCircuitOpenError as CircuitBreakerOpenError,
  RPCTimeoutError as RequestTimeoutError,
  RPCRemoteError as RPCServerError,
};
export default RPCClient;
