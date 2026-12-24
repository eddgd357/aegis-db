// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { Buffer } from 'node:buffer';
import net from 'node:net';
import tls from 'node:tls';

import { loadTlsOptions } from '../security/tls.mjs';
import {
  RESPError,
  RESPParser,
  encodeRESP,
  simpleString,
} from './resp-codec.mjs';

const OK = simpleString('OK');
const QUEUED = simpleString('QUEUED');
const PONG = simpleString('PONG');
const NO_REPLY = Symbol('no-reply');
const WRONGTYPE = 'WRONGTYPE Operation against a key holding the wrong kind of value';
const INTEGER_ERROR = 'ERR value is not an integer or out of range';
const FLOAT_ERROR = 'ERR value is not a valid float';
const MIN_INTEGER = -(2n ** 63n);
const MAX_INTEGER = 2n ** 63n - 1n;
const MAX_STREAM_COMPONENT = 2n ** 64n - 1n;
const STREAM_ID_ERROR = 'ERR Invalid stream ID specified as stream command argument';
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_FRAME_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_QUEUED_COMMANDS = 10_000;
const DEFAULT_MAX_WRITE_BUFFER_BYTES = 64 * 1024 * 1024;
const READ_COMMANDS = new Set([
  'GET', 'MGET', 'EXISTS', 'STRLEN', 'TTL', 'HGET', 'HMGET', 'HGETALL',
  'HEXISTS', 'HLEN', 'LLEN', 'LRANGE', 'ZSCORE', 'ZCARD', 'ZRANGE',
  'ZREVRANGE', 'ZRANGEBYSCORE', 'XLEN', 'XRANGE', 'XREVRANGE', 'XREAD',
]);
const WRITE_COMMANDS = new Set([
  'SET', 'MSET', 'DEL', 'INCR', 'INCRBY', 'DECR', 'DECRBY', 'APPEND',
  'EXPIRE', 'PERSIST', 'HSET', 'HDEL', 'LPUSH', 'RPUSH', 'LPOP', 'RPOP',
  'ZADD', 'ZREM', 'XADD', 'XDEL',
]);

const COMMAND_NAMES = [
  'PING', 'ECHO', 'HELLO', 'AUTH', 'INFO', 'DBSIZE', 'FLUSHDB', 'COMMAND', 'QUIT', 'CLIENT',
  'GET', 'SET', 'MGET', 'MSET', 'DEL', 'EXISTS', 'INCR', 'INCRBY', 'DECR', 'DECRBY',
  'APPEND', 'STRLEN', 'EXPIRE', 'TTL', 'PERSIST', 'KEYS', 'SCAN',
  'HSET', 'HGET', 'HMGET', 'HGETALL', 'HDEL', 'HEXISTS', 'HLEN',
  'LPUSH', 'RPUSH', 'LPOP', 'RPOP', 'LLEN', 'LRANGE',
  'ZADD', 'ZREM', 'ZSCORE', 'ZRANGE', 'ZREVRANGE', 'ZCARD', 'ZRANGEBYSCORE',
  'XADD', 'XLEN', 'XRANGE', 'XREVRANGE', 'XREAD', 'XDEL',
  'SUBSCRIBE', 'UNSUBSCRIBE', 'PUBLISH', 'PSUBSCRIBE', 'PUNSUBSCRIBE',
  'MULTI', 'EXEC', 'DISCARD',
];

class CommandError extends Error {}

/** @param {unknown} value @param {string} name @param {number} [minimum] */
function integerOption(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be a safe integer of at least ${minimum}`);
  }
}

/** @param {unknown} value @returns {Buffer} */
function bytes(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value);
  throw new CommandError('ERR Command arguments must be bulk strings');
}

/** @param {Buffer} value */
function integer(value) {
  const text = value.toString();
  if (!/^-?\d+$/.test(text)) throw new CommandError(INTEGER_ERROR);
  const result = BigInt(text);
  if (result < MIN_INTEGER || result > MAX_INTEGER) throw new CommandError(INTEGER_ERROR);
  return result;
}

/**
 * @typedef {{ ms: bigint, seq: bigint }} StreamID
 * @typedef {{ id: StreamID, exclusive: boolean }} StreamBound
 */

/** @param {Buffer | string} value @param {bigint | null} [defaultSequence] @returns {StreamID} */
function parseStreamID(value, defaultSequence = null) {
  const match = /^(\d+)(?:-(\d+))?$/.exec(value.toString());
  if (match === null || (match[2] === undefined && defaultSequence === null)) {
    throw new CommandError(STREAM_ID_ERROR);
  }
  const ms = BigInt(match[1]);
  const seq = match[2] === undefined ? defaultSequence : BigInt(match[2]);
  if (ms > MAX_STREAM_COMPONENT || seq > MAX_STREAM_COMPONENT) {
    throw new CommandError(STREAM_ID_ERROR);
  }
  return { ms, seq };
}

/** @param {StreamID} left @param {StreamID} right */
function compareStreamIDs(left, right) {
  return left.ms < right.ms ? -1 : left.ms > right.ms ? 1
    : left.seq < right.seq ? -1 : left.seq > right.seq ? 1 : 0;
}

/** @param {StreamID} id */
function formatStreamID(id) {
  return `${id.ms}-${id.seq}`;
}

/** @param {StreamID | null} last @param {number} now @returns {StreamID} */
function nextStreamID(last, now) {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new CommandError('ERR Unable to generate a stream ID from the current time');
  }
  const milliseconds = BigInt(now);
  if (last === null || milliseconds > last.ms) {
    return { ms: milliseconds, seq: milliseconds === 0n ? 1n : 0n };
  }
  if (last.seq === MAX_STREAM_COMPONENT) {
    if (last.ms === MAX_STREAM_COMPONENT) throw new CommandError('ERR Stream ID space exhausted');
    return { ms: last.ms + 1n, seq: 0n };
  }
  return { ms: last.ms, seq: last.seq + 1n };
}

/** @param {Buffer} value @param {bigint} defaultSequence @returns {StreamBound} */
function parseStreamBound(value, defaultSequence) {
  let text = value.toString();
  const exclusive = text.startsWith('(');
  if (exclusive) text = text.slice(1);
  let id;
  if (text === '-') id = { ms: 0n, seq: 0n };
  else if (text === '+') id = { ms: MAX_STREAM_COMPONENT, seq: MAX_STREAM_COMPONENT };
  else id = parseStreamID(text, defaultSequence);
  return { id, exclusive };
}

/** @param {Buffer} value @param {boolean} allowZero */
function streamCount(value, allowZero) {
  const result = integer(value);
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw new CommandError(INTEGER_ERROR);
  if (result < 0n || (!allowZero && result === 0n)) {
    throw new CommandError(`ERR COUNT must be ${allowZero ? '>= 0' : '> 0'}`);
  }
  return Number(result);
}

/** @param {Buffer} value */
function float(value) {
  const text = value.toString();
  const lower = text.toLowerCase();
  if (lower === 'inf' || lower === '+inf') return Number.POSITIVE_INFINITY;
  if (lower === '-inf') return Number.NEGATIVE_INFINITY;
  if (text.trim() !== text || text.length === 0) throw new CommandError(FLOAT_ERROR);
  const result = Number(text);
  if (Number.isNaN(result)) throw new CommandError(FLOAT_ERROR);
  return result;
}

/** @param {number} value */
function score(value) {
  if (Object.is(value, -0)) return '0';
  if (value === Number.POSITIVE_INFINITY) return 'inf';
  if (value === Number.NEGATIVE_INFINITY) return '-inf';
  return String(value);
}

/** @param {Buffer} pattern @returns {(value: Buffer) => boolean} */
export function compileGlob(pattern) {
  const source = [...pattern.toString()];
  const tokens = [];
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === '*') {
      if (tokens.at(-1)?.type !== 'anySequence') tokens.push({ type: 'anySequence' });
    } else if (character === '?') {
      tokens.push({ type: 'anyCharacter' });
    } else if (character === '\\') {
      tokens.push({ type: 'literal', value: source[index + 1] ?? '\\' });
      index += index + 1 < source.length ? 1 : 0;
    } else if (character === '[') {
      const close = source.indexOf(']', index + 1);
      if (close < 0) {
        tokens.push({ type: 'literal', value: '[' });
        continue;
      }
      const content = source.slice(index + 1, close);
      const negated = content[0] === '^';
      if (negated) content.shift();
      tokens.push({
        type: 'class',
        test(candidate) {
          let matched = false;
          for (let position = 0; position < content.length; position += 1) {
            let first = content[position];
            if (first === '\\' && position + 1 < content.length) first = content[++position];
            if (content[position + 1] === '-' && position + 2 < content.length) {
              let lastIndex = position + 2;
              if (content[lastIndex] === '\\' && lastIndex + 1 < content.length) lastIndex += 1;
              const last = content[lastIndex];
              if (first <= candidate && candidate <= last) matched = true;
              position = lastIndex;
            } else if (first === candidate) {
              matched = true;
            }
          }
          return negated ? !matched : matched;
        },
      });
      index = close;
    } else {
      tokens.push({ type: 'literal', value: character });
    }
  }

  return (value) => {
    const subject = [...value.toString()];
    let patternIndex = 0;
    let valueIndex = 0;
    let starIndex = -1;
    let starValueIndex = 0;
    while (valueIndex < subject.length) {
      const token = tokens[patternIndex];
      if (token !== undefined && (token.type === 'anyCharacter'
        || (token.type === 'literal' && token.value === subject[valueIndex])
        || (token.type === 'class' && token.test(subject[valueIndex])))) {
        patternIndex += 1;
        valueIndex += 1;
      } else if (token?.type === 'anySequence') {
        starIndex = patternIndex;
        patternIndex += 1;
        starValueIndex = valueIndex;
      } else if (starIndex >= 0) {
        patternIndex = starIndex + 1;
        starValueIndex += 1;
        valueIndex = starValueIndex;
      } else {
        return false;
      }
    }
    while (tokens[patternIndex]?.type === 'anySequence') patternIndex += 1;
    return patternIndex === tokens.length;
  };
}

/** @param {Buffer} pattern @param {Buffer} value */
export function globMatch(pattern, value) {
  return compileGlob(pattern)(value);
}

/** @param {string} command @param {Buffer[]} args @returns {Buffer[]} */
function commandKeys(command, args) {
  if (command === 'MGET' || command === 'DEL') return args.slice(1);
  if (command === 'MSET') return args.slice(1).filter((_value, index) => index % 2 === 0);
  if (command === 'XREAD') {
    const streams = args.findIndex((arg, index) => index > 0 && arg.toString().toUpperCase() === 'STREAMS');
    if (streams < 0) return [];
    const operands = args.slice(streams + 1);
    return operands.slice(0, Math.floor(operands.length / 2));
  }
  return args[1] === undefined ? [] : [args[1]];
}

/** @param {string} command @param {unknown[]} args @param {number} min @param {number} [max] */
function arity(command, args, min, max = min) {
  if (args.length < min || args.length > max) {
    throw new CommandError(`ERR wrong number of arguments for '${command.toLowerCase()}' command`);
  }
}

/** @param {number} start @param {number} stop @param {number} length */
function rangeIndices(start, stop, length) {
  const first = start < 0 ? Math.max(length + start, 0) : Math.min(start, length);
  const last = stop < 0 ? length + stop : Math.min(stop, length - 1);
  if (first >= length || last < first || last < 0) return [0, -1];
  return [first, last];
}

/**
 * Redis-compatible RESP2/RESP3 server backed by an open LSMStore.
 * The store remains owned by the caller and is not closed by close().
 */
export class RESPServer {
  /**
   * @param {import('../storage/lsm-store.mjs').LSMStore | object} store
   * @param {object} [options]
   */
  constructor(store, options = {}) {
    if (store !== null && typeof store === 'object' && typeof store.get !== 'function' && store.store) {
      options = store;
      store = store.store;
    }
    if (store === null || typeof store !== 'object'
      || typeof store.get !== 'function' || typeof store.put !== 'function'
      || typeof store.delete !== 'function' || typeof store.scan !== 'function') {
      throw new TypeError('RESPServer requires an open LSMStore');
    }
    this.store = store;
    this.options = options;
    this.rbac = options.rbac ?? null;
    if (this.rbac !== null && (typeof this.rbac.verifySession !== 'function'
      || typeof this.rbac.authenticate !== 'function' || typeof this.rbac.assertAuthorized !== 'function')) {
      throw new TypeError('rbac must expose verifySession(), authenticate(), and assertAuthorized()');
    }
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.idleTimeout = options.idleTimeout ?? options.socketTimeout ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.frameTimeout = options.frameTimeout ?? options.commandTimeout ?? DEFAULT_FRAME_TIMEOUT_MS;
    this.maxQueuedCommands = options.maxQueuedCommands ?? DEFAULT_MAX_QUEUED_COMMANDS;
    this.maxWriteBufferBytes = options.maxWriteBufferBytes ?? DEFAULT_MAX_WRITE_BUFFER_BYTES;
    integerOption(this.idleTimeout, 'idleTimeout');
    integerOption(this.frameTimeout, 'frameTimeout');
    integerOption(this.maxQueuedCommands, 'maxQueuedCommands', 1);
    integerOption(this.maxWriteBufferBytes, 'maxWriteBufferBytes', 1);
    this.tlsEnabled = options.tls !== undefined && options.tls !== null;
    this.protocol = this.tlsEnabled ? 'rediss' : 'redis';
    const tlsOptions = this.tlsEnabled
      ? {
          ...loadTlsOptions(options.tls),
          handshakeTimeout: this.idleTimeout > 0 ? Math.min(this.idleTimeout, 30_000) : 30_000,
        }
      : null;
    this.server = this.tlsEnabled
      ? tls.createServer(tlsOptions, (socket) => this._accept(socket))
      : net.createServer((socket) => this._accept(socket));
    this._rawSockets = new Set();
    this.server.on('connection', (socket) => {
      if (this._closing) {
        socket.destroy();
        return;
      }
      this._rawSockets.add(socket);
      socket.once('close', () => this._rawSockets.delete(socket));
    });
    this.server.on('error', (error) => {
      if (this._listening) this.emitError?.(error);
    });
    this.clients = new Set();
    this._nextClientId = 1;
    this._tail = Promise.resolve();
    this._listening = false;
    this._closing = false;
    this._closePromise = null;
    this.port = null;
    this.host = null;
  }

  address() {
    return this.server.address();
  }

  /** @param {number} [port] @param {string} [host] */
  async listen(port = 6379, host = '127.0.0.1') {
    if (this._listening) throw new Error('RESP server is already listening');
    if (this._closing) throw new Error('RESP server is closed');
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

  _accept(socket) {
    if (this._closing) {
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    const client = {
      id: this._nextClientId++,
      socket,
      parser: new RESPParser(this.options.parser),
      protocol: 2,
      name: null,
      session: null,
      token: null,
      frameTimer: null,
      ending: false,
      channels: new Set(),
      patterns: new Set(),
      multi: false,
      queue: [],
      tail: Promise.resolve(),
      closeAfterReply: false,
    };
    this.clients.add(client);
    if (this.idleTimeout > 0) socket.setTimeout(this.idleTimeout);
    socket.on('timeout', () => socket.destroy());
    socket.on('data', (chunk) => {
      socket.pause();
      client.tail = client.tail.then(() => this._processChunk(client, chunk))
        .catch((error) => {
          this.emitError?.(error);
          client.ending = true;
          socket.destroy();
        })
        .finally(() => {
          if (!client.ending && !socket.destroyed) socket.resume();
        });
    });
    const remove = () => {
      clearTimeout(client.frameTimer);
      client.frameTimer = null;
      this.clients.delete(client);
      client.channels.clear();
      client.patterns.clear();
      client.queue.length = 0;
    };
    socket.on('close', remove);
    socket.on('end', remove);
    socket.on('error', () => undefined);
  }

  _updateFrameTimer(client) {
    if (client.ending || client.socket.destroyed) return;
    if (client.parser.bufferedBytes === 0 || this.frameTimeout === 0) {
      clearTimeout(client.frameTimer);
      client.frameTimer = null;
      return;
    }
    if (client.frameTimer !== null) return;
    client.frameTimer = setTimeout(() => {
      client.frameTimer = null;
      if (client.ending || client.socket.destroyed) return;
      client.ending = true;
      client.socket.end(encodeRESP(
        new RESPError('ERR Protocol error: Command assembly timed out'),
        client.protocol,
      ));
    }, this.frameTimeout);
    client.frameTimer.unref();
  }

  /** @param {() => Promise<unknown>} operation */
  _enqueue(operation) {
    const result = this._tail.then(operation, operation);
    this._tail = result.then(() => undefined, () => undefined);
    return result;
  }

  async _processChunk(client, chunk) {
    if (client.ending || client.socket.destroyed) return;
    let commands;
    try {
      commands = client.parser.push(chunk);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      client.ending = true;
      clearTimeout(client.frameTimer);
      client.frameTimer = null;
      client.socket.end(encodeRESP(new RESPError(`ERR Protocol error: ${message}`), client.protocol));
      return;
    }
    this._updateFrameTimer(client);
    for (const command of commands) {
      if (client.ending || client.socket.destroyed || client.closeAfterReply) break;
      let response;
      try {
        if (!Array.isArray(command) || command.length === 0) {
          throw new CommandError('ERR unknown command');
        }
        response = await this._enqueue(() => this._execute(client, command.map(bytes), true));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        response = new RESPError(message.startsWith('ERR ') || message.startsWith('WRONGTYPE ')
          || message.startsWith('NOPROTO ') || message.startsWith('EXECABORT ')
          || message.startsWith('NOAUTH ') || message.startsWith('NOPERM ')
          ? message
          : `ERR ${message}`);
      }
      if (response !== NO_REPLY) this._send(client, response);
    }
  }

  _send(client, value) {
    if (client.socket.destroyed || !client.socket.writable) return;
    const payload = encodeRESP(value, client.protocol);
    if (client.socket.writableLength + payload.length > this.maxWriteBufferBytes) {
      client.ending = true;
      clearTimeout(client.frameTimer);
      client.frameTimer = null;
      client.socket.destroy();
      return;
    }
    if (client.closeAfterReply) client.socket.end(payload);
    else client.socket.write(payload);
  }

  async close() {
    if (this._closePromise !== null) return this._closePromise;
    this._closing = true;
    this._closePromise = (async () => {
      for (const client of this.clients) {
        clearTimeout(client.frameTimer);
        client.frameTimer = null;
        client.ending = true;
        client.channels.clear();
        client.patterns.clear();
        client.socket.destroy();
      }
      this.clients.clear();
      for (const socket of this._rawSockets) {
        socket.destroy();
      }
      this._rawSockets.clear();
      if (this.server.listening) {
        await new Promise((resolve, reject) => {
          this.server.close((error) => error ? reject(error) : resolve());
        });
      }
      this._listening = false;
      await this._tail;
    })();
    return this._closePromise;
  }

  async _readRecord(key, expectedType = null) {
    const raw = await this.store.get(key);
    if (raw === null) return null;
    let record;
    try {
      record = JSON.parse(raw.toString('utf8'));
      if (record?.v !== 1 || !['s', 'h', 'l', 'z', 'x'].includes(record.t)) throw new Error('invalid');
    } catch {
      throw new CommandError('ERR Corrupt database value');
    }
    if (record.e !== null && (!Number.isFinite(record.e) || typeof record.e !== 'number')) {
      throw new CommandError('ERR Corrupt database expiration');
    }
    if (record.e !== null && record.e <= this.now()) {
      await this.store.delete(key);
      return null;
    }
    if (expectedType !== null && record.t !== expectedType) {
      throw new CommandError(WRONGTYPE);
    }
    return record;
  }

  _writeRecord(key, record) {
    return this.store.put(key, Buffer.from(JSON.stringify(record)));
  }

  _stringRecord(value, expiresAt = null) {
    return { v: 1, t: 's', e: expiresAt, d: bytes(value).toString('base64') };
  }

  _stringValue(record) {
    return Buffer.from(record.d, 'base64');
  }

  _hashEntries(record) {
    return record.d.map(([field, value]) => [Buffer.from(field, 'base64'), Buffer.from(value, 'base64')]);
  }

  _hashRecord(entries, expiresAt = null) {
    return {
      v: 1,
      t: 'h',
      e: expiresAt,
      d: entries.map(([field, value]) => [field.toString('base64'), value.toString('base64')]),
    };
  }

  _listEntries(record) {
    return record.d.map((value) => Buffer.from(value, 'base64'));
  }

  _listRecord(entries, expiresAt = null) {
    return { v: 1, t: 'l', e: expiresAt, d: entries.map((value) => value.toString('base64')) };
  }

  _zsetEntries(record) {
    return record.d.map(([member, value]) => ({ member: Buffer.from(member, 'base64'), score: Number(value) }));
  }

  _zsetRecord(entries, expiresAt = null) {
    return {
      v: 1,
      t: 'z',
      e: expiresAt,
      d: entries.map((entry) => [entry.member.toString('base64'), score(entry.score)]),
    };
  }

  _streamState(record) {
    try {
      if (!Array.isArray(record.d)) throw new Error('invalid stream entries');
      let previous = null;
      const entries = record.d.map((stored) => {
        if (!Array.isArray(stored) || stored.length !== 2
          || !Array.isArray(stored[1]) || stored[1].length % 2 !== 0) {
          throw new Error('invalid stream entry');
        }
        const id = parseStreamID(stored[0]);
        if (previous !== null && compareStreamIDs(previous, id) >= 0) {
          throw new Error('unordered stream entries');
        }
        previous = id;
        return { id, fields: stored[1].map((value) => Buffer.from(value, 'base64')) };
      });
      const last = parseStreamID(record.l);
      if (previous !== null && compareStreamIDs(previous, last) > 0) {
        throw new Error('invalid last stream ID');
      }
      return { entries, last };
    } catch {
      throw new CommandError('ERR Corrupt database stream');
    }
  }

  _streamRecord(state, expiresAt = null) {
    return {
      v: 1,
      t: 'x',
      e: expiresAt,
      l: formatStreamID(state.last),
      d: state.entries.map((entry) => [
        formatStreamID(entry.id),
        entry.fields.map((value) => value.toString('base64')),
      ]),
    };
  }

  _streamEntryValue(entry) {
    return [Buffer.from(formatStreamID(entry.id)), entry.fields];
  }

  _sortedZset(record, reverse = false) {
    const entries = this._zsetEntries(record);
    entries.sort((left, right) => left.score - right.score || Buffer.compare(left.member, right.member));
    if (reverse) entries.reverse();
    return entries;
  }

  async _allKeys() {
    const keys = [];
    for await (const [key] of this.store.scan()) {
      if (await this._readRecord(key) !== null) keys.push(Buffer.from(key));
    }
    return keys;
  }

  async _authenticate(client, username, credential) {
    const token = await this.rbac.authenticate(username, credential);
    const session = this.rbac.verifySession(token);
    if (session.sub !== username) throw new CommandError('ERR invalid username or password');
    client.session = session;
    client.token = token;
    return session;
  }

  _authorizeCommand(client, command, args) {
    if (this.rbac === null || ['AUTH', 'HELLO', 'QUIT'].includes(command)) return;
    try {
      client.session = client.token === null ? null : this.rbac.verifySession(client.token);
    } catch {
      client.session = null;
      client.token = null;
    }
    if (client.session === null) throw new CommandError('NOAUTH Authentication required');
    if (READ_COMMANDS.has(command)) {
      for (const key of commandKeys(command, args)) {
        this.rbac.assertAuthorized(client.session.sub, 'kv:read', key.toString('utf8'));
      }
    } else if (WRITE_COMMANDS.has(command)) {
      for (const key of commandKeys(command, args)) {
        this.rbac.assertAuthorized(client.session.sub, 'kv:write', key.toString('utf8'));
      }
    } else if (command === 'KEYS' || command === 'SCAN') {
      this.rbac.assertAuthorized(client.session.sub, 'kv:read', '*');
    } else if (command === 'FLUSHDB') {
      this.rbac.assertAuthorized(client.session.sub, 'admin:compact');
    }
  }

  async _execute(client, args, queueTransactions) {
    const command = args[0].toString().toUpperCase();
    if (queueTransactions && client.multi && !['MULTI', 'EXEC', 'DISCARD', 'QUIT'].includes(command)) {
      if (!COMMAND_NAMES.includes(command)) throw new CommandError(`ERR unknown command '${args[0]}'`);
      if (client.queue.length >= this.maxQueuedCommands) {
        throw new CommandError('ERR too many queued commands');
      }
      client.queue.push(args.map((arg) => Buffer.from(arg)));
      return QUEUED;
    }
    if ((client.channels.size > 0 || client.patterns.size > 0)
      && !['SUBSCRIBE', 'UNSUBSCRIBE', 'PSUBSCRIBE', 'PUNSUBSCRIBE', 'PING', 'QUIT'].includes(command)) {
      throw new CommandError("ERR Can't execute command in subscribed mode");
    }
    this._authorizeCommand(client, command, args);

    switch (command) {
      case 'PING':
        arity(command, args, 1, 2);
        return args.length === 2 ? args[1] : PONG;
      case 'ECHO':
        arity(command, args, 2);
        return args[1];
      case 'AUTH': {
        arity(command, args, 2, 3);
        if (this.rbac === null) throw new CommandError('ERR Client sent AUTH, but no password is set');
        const username = args.length === 2 ? null : args[1].toString();
        const credential = args.at(-1).toString();
        if (username === null) {
          try {
            client.session = this.rbac.verifySession(credential);
            client.token = credential;
          } catch {
            throw new CommandError('ERR invalid session token');
          }
        } else {
          await this._authenticate(client, username, credential);
        }
        return OK;
      }
      case 'HELLO': {
        arity(command, args, 1, 8);
        let protocol = client.protocol;
        let index = 1;
        if (args.length > 1) {
          const requested = args[1].toString();
          if (requested !== '2' && requested !== '3') {
            throw new CommandError('NOPROTO unsupported protocol version');
          }
          protocol = Number(requested);
          index = 2;
        }
        while (index < args.length) {
          const option = args[index].toString().toUpperCase();
          if (option === 'SETNAME' && index + 1 < args.length) {
            client.name = args[index + 1].toString();
            index += 2;
          } else if (option === 'AUTH' && index + 2 < args.length) {
            if (this.rbac === null) throw new CommandError('ERR Client sent AUTH, but no password is set');
            await this._authenticate(client, args[index + 1].toString(), args[index + 2].toString());
            index += 3;
          } else {
            throw new CommandError('ERR syntax error');
          }
        }
        client.protocol = protocol;
        return new Map([
          [Buffer.from('server'), Buffer.from('aegis-db')],
          [Buffer.from('version'), Buffer.from('0.3.0')],
          [Buffer.from('proto'), protocol],
          [Buffer.from('id'), client.id],
          [Buffer.from('mode'), Buffer.from('standalone')],
          [Buffer.from('role'), Buffer.from('master')],
        ]);
      }
      case 'INFO': {
        arity(command, args, 1, 2);
        const stats = this.store.stats();
        return Buffer.from([
          '# Server',
          'aegis_version:0.3.0',
          `resp_version:${client.protocol}`,
          `process_id:${process.pid}`,
          `uptime_in_seconds:${Math.floor(process.uptime())}`,
          '# Keyspace',
          `db0:keys=${(await this._allKeys()).length},expires=0`,
          `lsm_last_sequence:${stats.lastSequence}`,
          '',
        ].join('\r\n'));
      }
      case 'DBSIZE':
        arity(command, args, 1);
        return (await this._allKeys()).length;
      case 'FLUSHDB': {
        arity(command, args, 1, 2);
        if (args.length === 2 && !['ASYNC', 'SYNC'].includes(args[1].toString().toUpperCase())) {
          throw new CommandError('ERR syntax error');
        }
        const operations = [];
        for await (const [key] of this.store.scan()) operations.push({ type: 'delete', key });
        if (operations.length > 0) await this.store.writeBatch(operations);
        return OK;
      }
      case 'COMMAND': {
        arity(command, args, 1, Number.MAX_SAFE_INTEGER);
        if (args.length === 1) return COMMAND_NAMES.map((name) => [Buffer.from(name), -1]);
        const subcommand = args[1].toString().toUpperCase();
        if (subcommand === 'COUNT') {
          arity(command, args, 2);
          return COMMAND_NAMES.length;
        }
        if (subcommand === 'INFO') {
          if (args.length === 2) return [];
          return args.slice(2).map((name) => COMMAND_NAMES.includes(name.toString().toUpperCase())
            ? [Buffer.from(name.toString().toUpperCase()), -1]
            : null);
        }
        return COMMAND_NAMES.map((name) => Buffer.from(name));
      }
      case 'CLIENT': {
        arity(command, args, 2, 3);
        const subcommand = args[1].toString().toUpperCase();
        if (subcommand === 'SETNAME') {
          arity(command, args, 3);
          const name = args[2].toString();
          if (/[\s\0]/u.test(name)) throw new CommandError('ERR Client names cannot contain spaces');
          client.name = name;
          return OK;
        }
        if (subcommand === 'GETNAME') {
          arity(command, args, 2);
          return client.name === null ? null : Buffer.from(client.name);
        }
        if (subcommand === 'ID') {
          arity(command, args, 2);
          return client.id;
        }
        throw new CommandError(`ERR Unknown CLIENT subcommand '${args[1]}'`);
      }
      case 'QUIT':
        arity(command, args, 1);
        client.closeAfterReply = true;
        return OK;
      case 'GET': {
        arity(command, args, 2);
        const record = await this._readRecord(args[1], 's');
        return record === null ? null : this._stringValue(record);
      }
      case 'SET': {
        arity(command, args, 3, 7);
        let expiresAt = null;
        let nx = false;
        let xx = false;
        for (let index = 3; index < args.length; index += 1) {
          const option = args[index].toString().toUpperCase();
          if ((option === 'EX' || option === 'PX') && index + 1 < args.length && expiresAt === null) {
            const duration = integer(args[++index]);
            if (duration <= 0n) throw new CommandError('ERR invalid expire time in set');
            const milliseconds = duration * (option === 'EX' ? 1000n : 1n);
            const target = this.now() + Number(milliseconds);
            if (!Number.isSafeInteger(target)) throw new CommandError('ERR invalid expire time in set');
            expiresAt = target;
          } else if (option === 'NX' && !nx && !xx) nx = true;
          else if (option === 'XX' && !nx && !xx) xx = true;
          else throw new CommandError('ERR syntax error');
        }
        const existing = await this._readRecord(args[1]);
        if ((nx && existing !== null) || (xx && existing === null)) return null;
        await this._writeRecord(args[1], this._stringRecord(args[2], expiresAt));
        return OK;
      }
      case 'MGET': {
        arity(command, args, 2, Number.MAX_SAFE_INTEGER);
        const values = [];
        for (const key of args.slice(1)) {
          const record = await this._readRecord(key);
          values.push(record === null || record.t !== 's' ? null : this._stringValue(record));
        }
        return values;
      }
      case 'MSET': {
        arity(command, args, 3, Number.MAX_SAFE_INTEGER);
        if (args.length % 2 === 0) throw new CommandError(`ERR wrong number of arguments for 'mset' command`);
        await this.store.writeBatch(args.slice(1).reduce((operations, value, index, values) => {
          if (index % 2 === 0) operations.push({
            type: 'put',
            key: value,
            value: Buffer.from(JSON.stringify(this._stringRecord(values[index + 1]))),
          });
          return operations;
        }, []));
        return OK;
      }
      case 'DEL':
      case 'EXISTS': {
        arity(command, args, 2, Number.MAX_SAFE_INTEGER);
        let count = 0;
        const deletions = [];
        const deleted = new Set();
        for (const key of args.slice(1)) {
          const id = key.toString('base64');
          if (command === 'DEL' && deleted.has(id)) continue;
          if (await this._readRecord(key) !== null) {
            count += 1;
            if (command === 'DEL') {
              deleted.add(id);
              deletions.push({ type: 'delete', key });
            }
          }
        }
        if (deletions.length > 0) await this.store.writeBatch(deletions);
        return count;
      }
      case 'INCR':
      case 'DECR':
      case 'INCRBY':
      case 'DECRBY': {
        arity(command, args, command.endsWith('BY') ? 3 : 2);
        const record = await this._readRecord(args[1], 's');
        const current = record === null ? 0n : integer(this._stringValue(record));
        let amount = 1n;
        if (command.endsWith('BY')) amount = integer(args[2]);
        if (command.startsWith('DECR')) amount = -amount;
        const result = current + amount;
        if (result < MIN_INTEGER || result > MAX_INTEGER) {
          throw new CommandError('ERR increment or decrement would overflow');
        }
        await this._writeRecord(args[1], this._stringRecord(Buffer.from(String(result)), record?.e ?? null));
        return result;
      }
      case 'APPEND': {
        arity(command, args, 3);
        const record = await this._readRecord(args[1], 's');
        const value = record === null
          ? Buffer.from(args[2])
          : Buffer.concat([this._stringValue(record), args[2]]);
        await this._writeRecord(args[1], this._stringRecord(value, record?.e ?? null));
        return value.length;
      }
      case 'STRLEN': {
        arity(command, args, 2);
        const record = await this._readRecord(args[1], 's');
        return record === null ? 0 : this._stringValue(record).length;
      }
      case 'EXPIRE': {
        arity(command, args, 3);
        const seconds = integer(args[2]);
        const record = await this._readRecord(args[1]);
        if (record === null) return 0;
        const milliseconds = seconds * 1000n;
        const target = this.now() + Number(milliseconds);
        if (target <= this.now()) {
          await this.store.delete(args[1]);
        } else {
          if (!Number.isSafeInteger(target)) throw new CommandError(INTEGER_ERROR);
          record.e = target;
          await this._writeRecord(args[1], record);
        }
        return 1;
      }
      case 'TTL': {
        arity(command, args, 2);
        const record = await this._readRecord(args[1]);
        if (record === null) return -2;
        if (record.e === null) return -1;
        return Math.max(0, Math.ceil((record.e - this.now()) / 1000));
      }
      case 'PERSIST': {
        arity(command, args, 2);
        const record = await this._readRecord(args[1]);
        if (record === null || record.e === null) return 0;
        record.e = null;
        await this._writeRecord(args[1], record);
        return 1;
      }
      case 'KEYS': {
        arity(command, args, 2);
        const matches = compileGlob(args[1]);
        return (await this._allKeys()).filter(matches);
      }
      case 'SCAN': {
        arity(command, args, 2, 6);
        const cursorNumber = integer(args[1]);
        if (cursorNumber < 0n || cursorNumber > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new CommandError('ERR invalid cursor');
        }
        let pattern = null;
        let count = 10;
        for (let index = 2; index < args.length; index += 2) {
          const option = args[index].toString().toUpperCase();
          if (index + 1 >= args.length) throw new CommandError('ERR syntax error');
          if (option === 'MATCH') pattern = args[index + 1];
          else if (option === 'COUNT') {
            const parsed = integer(args[index + 1]);
            if (parsed <= 0n || parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
              throw new CommandError('ERR syntax error');
            }
            count = Number(parsed);
          } else throw new CommandError('ERR syntax error');
        }
        const keys = await this._allKeys();
        const start = Number(cursorNumber);
        const selected = keys.slice(start, start + count);
        const next = start + count < keys.length ? start + count : 0;
        if (pattern === null) return [Buffer.from(String(next)), selected];
        const matches = compileGlob(pattern);
        return [Buffer.from(String(next)), selected.filter(matches)];
      }
      case 'HSET': {
        arity(command, args, 4, Number.MAX_SAFE_INTEGER);
        if (args.length % 2 !== 0) throw new CommandError(`ERR wrong number of arguments for 'hset' command`);
        const key = args[1];
        const record = await this._readRecord(key, 'h');
        const entries = record === null ? [] : this._hashEntries(record);
        const positions = new Map(entries.map((entry, index) => [entry[0].toString('base64'), index]));
        let added = 0;
        for (let index = 2; index < args.length; index += 2) {
          const id = args[index].toString('base64');
          if (positions.has(id)) entries[positions.get(id)][1] = args[index + 1];
          else {
            positions.set(id, entries.length);
            entries.push([args[index], args[index + 1]]);
            added += 1;
          }
        }
        await this._writeRecord(key, this._hashRecord(entries, record?.e ?? null));
        return added;
      }
      case 'HGET': {
        arity(command, args, 3);
        const record = await this._readRecord(args[1], 'h');
        if (record === null) return null;
        const entry = this._hashEntries(record).find(([field]) => field.equals(args[2]));
        return entry?.[1] ?? null;
      }
      case 'HMGET': {
        arity(command, args, 3, Number.MAX_SAFE_INTEGER);
        const record = await this._readRecord(args[1], 'h');
        const entries = record === null ? [] : this._hashEntries(record);
        return args.slice(2).map((field) => entries.find(([candidate]) => candidate.equals(field))?.[1] ?? null);
      }
      case 'HGETALL': {
        arity(command, args, 2);
        const record = await this._readRecord(args[1], 'h');
        const entries = record === null ? [] : this._hashEntries(record);
        return client.protocol === 3 ? new Map(entries) : entries.flat();
      }
      case 'HDEL': {
        arity(command, args, 3, Number.MAX_SAFE_INTEGER);
        const record = await this._readRecord(args[1], 'h');
        if (record === null) return 0;
        const fields = new Set(args.slice(2).map((field) => field.toString('base64')));
        const entries = this._hashEntries(record);
        const retained = entries.filter(([field]) => !fields.has(field.toString('base64')));
        const removed = entries.length - retained.length;
        if (retained.length === 0) await this.store.delete(args[1]);
        else if (removed > 0) await this._writeRecord(args[1], this._hashRecord(retained, record.e));
        return removed;
      }
      case 'HEXISTS': {
        arity(command, args, 3);
        const record = await this._readRecord(args[1], 'h');
        return record !== null && this._hashEntries(record).some(([field]) => field.equals(args[2])) ? 1 : 0;
      }
      case 'HLEN': {
        arity(command, args, 2);
        const record = await this._readRecord(args[1], 'h');
        return record === null ? 0 : record.d.length;
      }
      case 'LPUSH':
      case 'RPUSH': {
        arity(command, args, 3, Number.MAX_SAFE_INTEGER);
        const record = await this._readRecord(args[1], 'l');
        let entries = record === null ? [] : this._listEntries(record);
        if (command === 'LPUSH') {
          entries = args.slice(2).reverse().concat(entries);
        } else {
          for (let index = 2; index < args.length; index += 1) entries.push(args[index]);
        }
        await this._writeRecord(args[1], this._listRecord(entries, record?.e ?? null));
        return entries.length;
      }
      case 'LPOP':
      case 'RPOP': {
        arity(command, args, 2, 3);
        const record = await this._readRecord(args[1], 'l');
        let count = null;
        if (args.length === 3) {
          const parsed = integer(args[2]);
          if (parsed < 0n || parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new CommandError('ERR value is out of range, must be positive');
          }
          count = Number(parsed);
        }
        if (record === null) return count === null ? null : [];
        const entries = this._listEntries(record);
        const amount = count === null ? 1 : Math.min(count, entries.length);
        const removed = command === 'LPOP' ? entries.splice(0, amount) : entries.splice(-amount, amount).reverse();
        if (entries.length === 0) await this.store.delete(args[1]);
        else await this._writeRecord(args[1], this._listRecord(entries, record.e));
        return count === null ? removed[0] ?? null : removed;
      }
      case 'LLEN': {
        arity(command, args, 2);
        const record = await this._readRecord(args[1], 'l');
        return record === null ? 0 : record.d.length;
      }
      case 'LRANGE': {
        arity(command, args, 4);
        const start = Number(integer(args[2]));
        const stop = Number(integer(args[3]));
        const record = await this._readRecord(args[1], 'l');
        if (record === null) return [];
        const entries = this._listEntries(record);
        const [first, last] = rangeIndices(start, stop, entries.length);
        return entries.slice(first, last + 1);
      }
      case 'ZADD': {
        arity(command, args, 4, Number.MAX_SAFE_INTEGER);
        let index = 2;
        let nx = false;
        let xx = false;
        let gt = false;
        let lt = false;
        let changed = false;
        let increment = false;
        while (index < args.length) {
          const option = args[index].toString().toUpperCase();
          if (option === 'NX' && !xx) nx = true;
          else if (option === 'XX' && !nx) xx = true;
          else if (option === 'GT' && !lt) gt = true;
          else if (option === 'LT' && !gt) lt = true;
          else if (option === 'CH') changed = true;
          else if (option === 'INCR') increment = true;
          else break;
          index += 1;
        }
        if ((args.length - index) % 2 !== 0 || index === args.length || (increment && args.length - index !== 2)) {
          throw new CommandError('ERR syntax error');
        }
        const record = await this._readRecord(args[1], 'z');
        const entries = record === null ? [] : this._zsetEntries(record);
        const byMember = new Map(entries.map((entry) => [entry.member.toString('base64'), entry]));
        let added = 0;
        let modifications = 0;
        let incremented = null;
        for (; index < args.length; index += 2) {
          const value = float(args[index]);
          if (!Number.isFinite(value) && increment) throw new CommandError(FLOAT_ERROR);
          const member = args[index + 1];
          const id = member.toString('base64');
          const existing = byMember.get(id);
          if (existing === undefined) {
            if (xx) continue;
            const entry = { member, score: value };
            entries.push(entry);
            byMember.set(id, entry);
            added += 1;
            modifications += 1;
            incremented = value;
          } else {
            if (nx) {
              incremented = null;
              continue;
            }
            const next = increment ? existing.score + value : value;
            if (Number.isNaN(next)) throw new CommandError('ERR resulting score is not a number (NaN)');
            if ((gt && next <= existing.score) || (lt && next >= existing.score)) {
              incremented = existing.score;
              continue;
            }
            if (next !== existing.score) modifications += 1;
            existing.score = next;
            incremented = next;
          }
        }
        if (modifications > 0) await this._writeRecord(args[1], this._zsetRecord(entries, record?.e ?? null));
        return increment ? incremented : changed ? modifications : added;
      }
      case 'ZREM': {
        arity(command, args, 3, Number.MAX_SAFE_INTEGER);
        const record = await this._readRecord(args[1], 'z');
        if (record === null) return 0;
        const members = new Set(args.slice(2).map((member) => member.toString('base64')));
        const entries = this._zsetEntries(record);
        const retained = entries.filter((entry) => !members.has(entry.member.toString('base64')));
        const removed = entries.length - retained.length;
        if (retained.length === 0) await this.store.delete(args[1]);
        else if (removed > 0) await this._writeRecord(args[1], this._zsetRecord(retained, record.e));
        return removed;
      }
      case 'ZSCORE': {
        arity(command, args, 3);
        const record = await this._readRecord(args[1], 'z');
        const entry = record === null ? undefined : this._zsetEntries(record)
          .find((candidate) => candidate.member.equals(args[2]));
        return entry === undefined ? null : Buffer.from(score(entry.score));
      }
      case 'ZCARD': {
        arity(command, args, 2);
        const record = await this._readRecord(args[1], 'z');
        return record === null ? 0 : record.d.length;
      }
      case 'ZRANGE':
      case 'ZREVRANGE': {
        arity(command, args, 4, 5);
        const withScores = args.length === 5 && args[4].toString().toUpperCase() === 'WITHSCORES';
        if (args.length === 5 && !withScores) throw new CommandError('ERR syntax error');
        const record = await this._readRecord(args[1], 'z');
        if (record === null) return [];
        const entries = this._sortedZset(record, command === 'ZREVRANGE');
        const [first, last] = rangeIndices(Number(integer(args[2])), Number(integer(args[3])), entries.length);
        const selected = entries.slice(first, last + 1);
        return withScores
          ? selected.flatMap((entry) => [entry.member, Buffer.from(score(entry.score))])
          : selected.map((entry) => entry.member);
      }
      case 'ZRANGEBYSCORE': {
        arity(command, args, 4, Number.MAX_SAFE_INTEGER);
        const parseBound = (value, lower) => {
          const text = value.toString();
          const exclusive = text.startsWith('(');
          const number = float(Buffer.from(exclusive ? text.slice(1) : text));
          return { number, exclusive, lower };
        };
        const minimum = parseBound(args[2], true);
        const maximum = parseBound(args[3], false);
        let withScores = false;
        let offset = 0;
        let count = Number.MAX_SAFE_INTEGER;
        for (let index = 4; index < args.length;) {
          const option = args[index].toString().toUpperCase();
          if (option === 'WITHSCORES' && !withScores) {
            withScores = true;
            index += 1;
          } else if (option === 'LIMIT' && index + 2 < args.length) {
            offset = Number(integer(args[index + 1]));
            count = Number(integer(args[index + 2]));
            if (offset < 0) throw new CommandError('ERR offset is out of range');
            index += 3;
          } else throw new CommandError('ERR syntax error');
        }
        const record = await this._readRecord(args[1], 'z');
        if (record === null || count < 0) return [];
        const entries = this._sortedZset(record).filter((entry) => {
          const above = minimum.exclusive ? entry.score > minimum.number : entry.score >= minimum.number;
          const below = maximum.exclusive ? entry.score < maximum.number : entry.score <= maximum.number;
          return above && below;
        }).slice(offset, count === Number.MAX_SAFE_INTEGER ? undefined : offset + count);
        return withScores
          ? entries.flatMap((entry) => [entry.member, Buffer.from(score(entry.score))])
          : entries.map((entry) => entry.member);
      }
      case 'XADD': {
        arity(command, args, 5, Number.MAX_SAFE_INTEGER);
        if (args.length % 2 === 0) throw new CommandError("ERR wrong number of arguments for 'xadd' command");
        const key = args[1];
        const requested = args[2].toString();
        const record = await this._readRecord(key, 'x');
        const state = record === null ? { entries: [], last: null } : this._streamState(record);
        let id;
        if (requested === '*') {
          id = nextStreamID(state.last, this.now());
        } else {
          id = parseStreamID(requested);
          if (id.ms === 0n && id.seq === 0n) {
            throw new CommandError('ERR The ID specified in XADD must be greater than 0-0');
          }
          if (state.last !== null && compareStreamIDs(id, state.last) <= 0) {
            throw new CommandError('ERR The ID specified in XADD is equal or smaller than the target stream top item');
          }
        }
        state.entries.push({ id, fields: args.slice(3) });
        state.last = id;
        await this._writeRecord(key, this._streamRecord(state, record?.e ?? null));
        return Buffer.from(formatStreamID(id));
      }
      case 'XLEN': {
        arity(command, args, 2);
        const record = await this._readRecord(args[1], 'x');
        return record === null ? 0 : this._streamState(record).entries.length;
      }
      case 'XRANGE':
      case 'XREVRANGE': {
        arity(command, args, 4, 6);
        if (args.length !== 4 && args.length !== 6) throw new CommandError('ERR syntax error');
        let count = Number.MAX_SAFE_INTEGER;
        if (args.length === 6) {
          if (args[4].toString().toUpperCase() !== 'COUNT') throw new CommandError('ERR syntax error');
          count = streamCount(args[5], true);
        }
        const maximum = parseStreamBound(command === 'XRANGE' ? args[3] : args[2], MAX_STREAM_COMPONENT);
        const minimum = parseStreamBound(command === 'XRANGE' ? args[2] : args[3], 0n);
        const record = await this._readRecord(args[1], 'x');
        if (record === null || count === 0) return [];
        const entries = this._streamState(record).entries.filter((entry) => {
          const above = compareStreamIDs(entry.id, minimum.id);
          const below = compareStreamIDs(entry.id, maximum.id);
          return (minimum.exclusive ? above > 0 : above >= 0)
            && (maximum.exclusive ? below < 0 : below <= 0);
        });
        if (command === 'XREVRANGE') entries.reverse();
        return entries.slice(0, count).map((entry) => this._streamEntryValue(entry));
      }
      case 'XREAD': {
        arity(command, args, 4, Number.MAX_SAFE_INTEGER);
        let count = Number.MAX_SAFE_INTEGER;
        let countSeen = false;
        let streamsSeen = false;
        let index = 1;
        while (index < args.length) {
          const option = args[index].toString().toUpperCase();
          if (option === 'STREAMS') {
            streamsSeen = true;
            index += 1;
            break;
          }
          if (option !== 'COUNT' || countSeen || index + 1 >= args.length) {
            throw new CommandError('ERR syntax error');
          }
          count = streamCount(args[index + 1], false);
          countSeen = true;
          index += 2;
        }
        const operands = args.length - index;
        if (!streamsSeen || operands === 0 || operands % 2 !== 0) {
          throw new CommandError('ERR syntax error');
        }
        const keyCount = operands / 2;
        const keys = args.slice(index, index + keyCount);
        const ids = args.slice(index + keyCount).map((value) => parseStreamID(value, 0n));
        const results = [];
        for (let stream = 0; stream < keyCount; stream += 1) {
          const record = await this._readRecord(keys[stream], 'x');
          if (record === null) continue;
          const entries = this._streamState(record).entries
            .filter((entry) => compareStreamIDs(entry.id, ids[stream]) > 0)
            .slice(0, count)
            .map((entry) => this._streamEntryValue(entry));
          if (entries.length > 0) results.push([keys[stream], entries]);
        }
        if (results.length === 0) return null;
        return client.protocol === 3 ? new Map(results) : results;
      }
      case 'XDEL': {
        arity(command, args, 3, Number.MAX_SAFE_INTEGER);
        const ids = args.slice(2).map((value) => formatStreamID(parseStreamID(value, 0n)));
        const record = await this._readRecord(args[1], 'x');
        if (record === null) return 0;
        const state = this._streamState(record);
        const deleted = new Set(ids);
        const retained = state.entries.filter((entry) => !deleted.has(formatStreamID(entry.id)));
        const removed = state.entries.length - retained.length;
        if (removed > 0) {
          state.entries = retained;
          await this._writeRecord(args[1], this._streamRecord(state, record.e));
        }
        return removed;
      }
      case 'SUBSCRIBE':
      case 'PSUBSCRIBE': {
        arity(command, args, 2, Number.MAX_SAFE_INTEGER);
        const patterned = command === 'PSUBSCRIBE';
        for (const channel of args.slice(1)) {
          const subscriptions = patterned ? client.patterns : client.channels;
          subscriptions.add(channel.toString('base64'));
          this._send(client, [
            Buffer.from(patterned ? 'psubscribe' : 'subscribe'),
            channel,
            client.channels.size + client.patterns.size,
          ]);
        }
        return NO_REPLY;
      }
      case 'UNSUBSCRIBE':
      case 'PUNSUBSCRIBE': {
        arity(command, args, 1, Number.MAX_SAFE_INTEGER);
        const patterned = command === 'PUNSUBSCRIBE';
        const subscriptions = patterned ? client.patterns : client.channels;
        let channels = args.slice(1);
        if (channels.length === 0) {
          channels = [...subscriptions].map((channel) => Buffer.from(channel, 'base64'));
          if (channels.length === 0) channels = [null];
        }
        for (const channel of channels) {
          if (channel !== null) subscriptions.delete(channel.toString('base64'));
          this._send(client, [
            Buffer.from(patterned ? 'punsubscribe' : 'unsubscribe'),
            channel,
            client.channels.size + client.patterns.size,
          ]);
        }
        return NO_REPLY;
      }
      case 'PUBLISH': {
        arity(command, args, 3);
        const channel = args[1].toString('base64');
        let receivers = 0;
        for (const receiver of this.clients) {
          if (receiver.channels.has(channel)) {
            this._send(receiver, [Buffer.from('message'), args[1], args[2]]);
            receivers += 1;
          }
          for (const pattern of receiver.patterns) {
            if (globMatch(Buffer.from(pattern, 'base64'), args[1])) {
              this._send(receiver, [Buffer.from('pmessage'), Buffer.from(pattern, 'base64'), args[1], args[2]]);
              receivers += 1;
            }
          }
        }
        return receivers;
      }
      case 'MULTI':
        arity(command, args, 1);
        if (client.multi) throw new CommandError('ERR MULTI calls can not be nested');
        client.multi = true;
        client.queue = [];
        return OK;
      case 'DISCARD':
        arity(command, args, 1);
        if (!client.multi) throw new CommandError('ERR DISCARD without MULTI');
        client.multi = false;
        client.queue = [];
        return OK;
      case 'EXEC': {
        arity(command, args, 1);
        if (!client.multi) throw new CommandError('ERR EXEC without MULTI');
        const queued = client.queue;
        client.multi = false;
        client.queue = [];
        const responses = [];
        for (const commandArgs of queued) {
          try {
            responses.push(await this._execute(client, commandArgs, false));
          } catch (error) {
            responses.push(new RESPError(error instanceof Error ? error.message : String(error)));
          }
        }
        return responses;
      }
      default:
        throw new CommandError(`ERR unknown command '${args[0]}'`);
    }
  }
}

/** @param {import('../storage/lsm-store.mjs').LSMStore} store @param {object} [options] */
export function createRESPServer(store, options = {}) {
  return new RESPServer(store, options);
}

export { RESPServer as RespServer };
export default RESPServer;
