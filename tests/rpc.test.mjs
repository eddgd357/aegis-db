import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { LSMStore } from '../src/storage/lsm-store.mjs';
import {
  FLAG_COMPRESSED,
  FLAG_ERROR,
  FLAG_RESPONSE,
  FRAME_HEADER_SIZE,
  MIN_FRAME_SIZE,
  OP_BATCH,
  OP_PING,
  RPCChecksumError,
  RPCFrameSizeError,
  RPCProtocolError,
  RPC_MAGIC,
  RPC_VERSION,
  FrameDecoder,
  decodeFrame,
  encodeFrame,
} from '../src/rpc/protocol.mjs';
import {
  RPCClient,
  RPCCircuitOpenError,
  RPCClientClosedError,
  RPCConnectionError,
  RPCRemoteError,
  RPCTimeoutError,
} from '../src/rpc/rpc-client.mjs';
import { RPCServer } from '../src/rpc/rpc-server.mjs';

const quietStore = {
  backgroundFlush: false,
  backgroundCompaction: false,
  closeFlush: false,
};

/** @param {import('node:test').TestContext} t */
async function fixture(t, serverOptions = {}, clientOptions = {}) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-rpc-'));
  const store = await LSMStore.open(directory, quietStore);
  const server = new RPCServer(store, serverOptions);
  await server.listen(0);
  const client = new RPCClient({
    port: server.port,
    requestTimeout: 2000,
    retryDelay: 10,
    ...clientOptions,
  });
  t.after(async () => {
    await client.close();
    await server.close();
    await store.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { directory, store, server, client };
}

/** @param {number} port @param {Buffer} request */
async function rawRequest(port, request) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    const decoder = new FrameDecoder();
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('Raw RPC response timed out'));
    }, 2000);
    socket.on('connect', () => socket.write(request));
    socket.on('data', (chunk) => {
      try {
        const frames = decoder.push(chunk);
        if (frames.length > 0) {
          clearTimeout(timer);
          socket.destroy();
          resolve(frames[0]);
        }
      } catch (error) {
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

test('frame codec exposes the specified layout and CRC32C coverage', () => {
  const payload = Buffer.from([0, 1, 2, 0, 255, 254]);
  const frame = encodeFrame(0x10203040, OP_PING, payload);
  assert.equal(frame.readUInt32BE(0), frame.length - 4);
  assert.equal(frame.subarray(4, 8).toString('ascii'), RPC_MAGIC);
  assert.equal(frame[8], RPC_VERSION);
  assert.equal(frame[9], 0);
  assert.equal(frame.readUInt32BE(10), 0x10203040);
  assert.equal(frame.readUInt16BE(14), OP_PING);
  assert.equal(frame.readUInt32BE(16), payload.length);
  assert.deepEqual(frame.subarray(FRAME_HEADER_SIZE, -4), payload);
  assert.equal(frame.length, MIN_FRAME_SIZE + payload.length);

  const decoded = decodeFrame(frame);
  assert.equal(decoded.streamId, 0x10203040);
  assert.equal(decoded.opCode, OP_PING);
  assert.deepEqual(decoded.payload, payload);
  assert.equal(decoded.response, false);
  assert.equal(decoded.compressed, false);
  assert.equal(decoded.crc32c, frame.readUInt32BE(frame.length - 4));

  const response = decodeFrame(encodeFrame({
    streamId: 9,
    opCode: OP_PING,
    payload: 'error',
    error: true,
  }));
  assert.equal((response.flags & (FLAG_RESPONSE | FLAG_ERROR)), FLAG_RESPONSE | FLAG_ERROR);
  assert.equal(response.error, true);
  assert.throws(() => decodeFrame(Buffer.concat([frame, Buffer.from([0])])), RPCProtocolError);
});

test('the compression flag and compress option produce equivalent valid frames', () => {
  const payload = Buffer.from('compressible payload '.repeat(128));
  const flagged = decodeFrame(encodeFrame({
    streamId: 8,
    opCode: OP_PING,
    flags: FLAG_COMPRESSED,
    payload,
  }));
  const enabled = decodeFrame(encodeFrame({
    streamId: 8,
    opCode: OP_PING,
    payload,
    compress: true,
  }));
  assert.equal(flagged.compressed, true);
  assert.equal(enabled.compressed, true);
  assert.deepEqual(flagged.payload, payload);
  assert.deepEqual(enabled.payload, payload);
  assert.equal(flagged.uncompressedLength, payload.length);
  assert.equal(flagged.encodedPayloadLength < payload.length, true);
});

test('streaming decoder handles every split point, single bytes, and coalesced frames', () => {
  const source = [
    encodeFrame(1, OP_PING, Buffer.alloc(0)),
    encodeFrame(2, OP_PING, Buffer.from('fragmented payload')),
    encodeFrame({ streamId: 3, opCode: OP_PING, payload: 'x'.repeat(4096), compress: true }),
  ];
  const input = Buffer.concat(source);
  for (let split = 0; split <= input.length; split += 1) {
    const decoder = new FrameDecoder();
    const frames = [
      ...decoder.push(input.subarray(0, split)),
      ...decoder.push(input.subarray(split)),
    ];
    assert.deepEqual(frames.map((frame) => frame.streamId), [1, 2, 3], `split ${split}`);
    assert.equal(decoder.bufferedBytes, 0);
  }

  const decoder = new FrameDecoder();
  const frames = [];
  for (const byte of input) frames.push(...decoder.feed(Buffer.from([byte])));
  assert.deepEqual(frames.map((frame) => frame.streamId), [1, 2, 3]);
  assert.deepEqual(frames[2].payload, Buffer.from('x'.repeat(4096)));
  assert.equal(decoder.push(Buffer.alloc(0)).length, 0);
});

test('CRC tampering, malformed headers, and frame/decompression limits are rejected', () => {
  const frame = encodeFrame(42, OP_PING, 'integrity');
  for (const offset of [0, 4, 8, 10, 16, FRAME_HEADER_SIZE, frame.length - 1]) {
    const tampered = Buffer.from(frame);
    tampered[offset] ^= 1;
    assert.throws(() => decodeFrame(tampered), [0, 4, 8, 16].includes(offset)
      ? RPCProtocolError
      : RPCChecksumError);
  }

  const oversized = Buffer.from(frame);
  oversized.writeUInt32BE(1000, 16);
  oversized.writeUInt32BE(FRAME_HEADER_SIZE + 1000, 0);
  const decoder = new FrameDecoder({ maxFrameSize: 64 });
  assert.throws(() => decoder.push(oversized), RPCFrameSizeError);
  assert.equal(decoder.bufferedBytes, 0);
  assert.throws(() => encodeFrame(1, OP_PING, Buffer.alloc(100), { maxFrameSize: 64 }),
    RPCFrameSizeError);

  const compressed = encodeFrame({
    streamId: 5,
    opCode: OP_PING,
    payload: Buffer.alloc(128 * 1024, 65),
    compress: true,
  });
  assert.equal(decodeFrame(compressed).compressed, true);
  assert.equal((decodeFrame(compressed).flags & FLAG_COMPRESSED) !== 0, true);
  assert.throws(() => decodeFrame(compressed, { maxPayloadSize: 1024 }), RPCProtocolError);
});

test('KV, BATCH, SCAN, PING, and STATS support binary data end to end', async (t) => {
  const { client, server } = await fixture(t, { compressResponses: true }, { poolSize: 3 });
  const binaryKey = Buffer.from([0, 255, 1, 0]);
  const binaryValue = Buffer.from([9, 0, 255, 8]);
  assert.equal(await client.get(binaryKey), null);
  const firstSequence = await client.put(binaryKey, binaryValue);
  assert.deepEqual(await client.get(binaryKey), binaryValue);
  assert.deepEqual(await client.get('missing'), null);
  assert.deepEqual((await client.ping('hello')).toString(), 'hello');
  assert.deepEqual((await client.ping()).toString(), 'PONG');

  const batchSequence = await client.batch([
    { type: 'put', key: 'a', value: 'one' },
    { type: 'put', key: 'b', value: 'two' },
    { type: 'put', key: 'c', value: 'three' },
    { type: 'delete', key: binaryKey },
  ]);
  assert.ok(batchSequence > firstSequence);
  assert.equal(await client.get(binaryKey), null);
  assert.deepEqual((await client.scan('a', 'c', { inclusiveEnd: true }))
    .map(([key, value]) => [key.toString(), value.toString()]), [
    ['a', 'one'],
    ['b', 'two'],
    ['c', 'three'],
  ]);
  assert.deepEqual((await client.scan({ prefix: 'b' }))
    .map(([key]) => key.toString()), ['b']);
  assert.deepEqual((await client.scan({ reverse: true, limit: 2 }))
    .map(([key]) => key.toString()), ['c', 'b']);
  assert.deepEqual(await Array.fromAsync(client.scanIterator('a', 'b')), [
    [Buffer.from('a'), Buffer.from('one')],
  ]);

  const deleteSequence = await client.delete('b');
  assert.ok(deleteSequence >= batchSequence);
  const stats = await client.stats();
  assert.equal(stats.lastSequence, deleteSequence);
  assert.equal(stats.rpc.requests >= 12, true);
  assert.equal(stats.rpc.clients >= 1, true);
  assert.equal(server.stats().responses >= 12, true);
  await assert.rejects(client.request(999, Buffer.alloc(0)), (error) => {
    assert.ok(error instanceof RPCRemoteError);
    assert.equal(error.remoteCode, 'UNKNOWN_OPCODE');
    return true;
  });
});

test('500 concurrent multiplexed calls complete correctly out of order', async (t) => {
  const completionOrder = [];
  const { client, server } = await fixture(t, {
    handlers: {
      PING: async (payload) => {
        const id = Number(payload.toString());
        await delay(id === 0 ? 25 : (500 - id) % 7);
        completionOrder.push(id);
        return payload;
      },
    },
  }, { poolSize: 8, requestTimeout: 4000 });
  const results = await Promise.all(Array.from({ length: 500 }, (_, id) => (
    client.request('PING', String(id))
  )));
  assert.equal(results.length, 500);
  for (let id = 0; id < results.length; id += 1) {
    assert.equal(results[id].toString(), String(id));
  }
  assert.equal(completionOrder.length, 500);
  assert.notDeepEqual(completionOrder, Array.from({ length: 500 }, (_, id) => id));
  assert.equal(client.inFlight, 0);
  assert.equal(server.stats().requests, 500);
  assert.equal(server.stats().responses, 500);
});

test('fragmented TCP input and CRC failures are handled without stopping the server', async (t) => {
  const { client, server } = await fixture(t);
  const fragmented = encodeFrame(77, OP_PING, 'byte-by-byte');
  const response = await new Promise((resolve, reject) => {
    const socket = net.createConnection({ port: server.port, host: '127.0.0.1' });
    const decoder = new FrameDecoder();
    const timer = setTimeout(() => reject(new Error('Fragmented response timed out')), 2000);
    socket.on('connect', async () => {
      for (const byte of fragmented) {
        if (!socket.write(Buffer.from([byte]))) await new Promise((done) => socket.once('drain', done));
        await delay(1);
      }
    });
    socket.on('data', (chunk) => {
      const frames = decoder.push(chunk);
      if (frames.length === 1) {
        clearTimeout(timer);
        socket.destroy();
        resolve(frames[0]);
      }
    });
    socket.on('error', reject);
  });
  assert.equal(response.streamId, 77);
  assert.equal(response.payload.toString(), 'byte-by-byte');

  const corrupt = encodeFrame(88, OP_PING, 'bad crc');
  corrupt[corrupt.length - 2] ^= 0x80;
  const rejected = await rawRequest(server.port, corrupt);
  assert.equal(rejected.error, true);
  assert.match(rejected.payload.toString(), /CRC32C/);
  assert.deepEqual((await client.ping('still-alive')).toString(), 'still-alive');
});

test('timeouts cancel server work and late completions do not corrupt later streams', async (t) => {
  let abortObserved;
  const aborted = new Promise((resolve) => { abortObserved = resolve; });
  const { client, server } = await fixture(t, {
    handlers: {
      PING: async (payload, { signal }) => {
        if (payload.toString() !== 'slow') return payload;
        await new Promise((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => {
            abortObserved();
            resolve();
          }, { once: true });
        });
        return Buffer.from('too late');
      },
    },
  }, { poolSize: 1 });
  await assert.rejects(client.ping('slow', { timeout: 30, retries: 0 }), RPCTimeoutError);
  await aborted;
  assert.equal(client.inFlight, 0);
  assert.equal(server.stats().cancelled, 1);
  assert.deepEqual((await client.ping('next-request')).toString(), 'next-request');

  const controller = new AbortController();
  const waiting = client.ping('slow', { signal: controller.signal, retries: 0 });
  controller.abort('test cancellation');
  await assert.rejects(waiting, (error) => error.name === 'AbortError');
  assert.equal(client.inFlight, 0);
});

test('client reconnects with exponential backoff after a server restart', async (t) => {
  const { store, server, client } = await fixture(t, {}, {
    poolSize: 2,
    retries: 10,
    retryDelay: 20,
    maxRetryDelay: 100,
    failureThreshold: 20,
  });
  await client.put('persistent', 'across-restart');
  await server.close();
  const reading = client.get('persistent');
  await delay(35);
  const restarted = new RPCServer(store);
  await restarted.listen(server.port);
  t.after(() => restarted.close());
  assert.deepEqual(await reading, Buffer.from('across-restart'));
  assert.deepEqual((await client.ping('reconnected')).toString(), 'reconnected');
  assert.equal(client.circuitState, 'closed');
});

test('circuit breaker opens on transport failures and recovers with a half-open probe', async (t) => {
  const { store, server, client } = await fixture(t, {}, {
    poolSize: 1,
    retries: 0,
    failureThreshold: 2,
    circuitResetTimeout: 80,
  });
  await server.close();
  await assert.rejects(client.ping('one'), RPCConnectionError);
  await assert.rejects(client.ping('two'), RPCConnectionError);
  assert.equal(client.circuitState, 'open');
  await assert.rejects(client.ping('blocked'), RPCCircuitOpenError);
  await delay(100);
  const restarted = new RPCServer(store);
  await restarted.listen(server.port);
  t.after(() => restarted.close());
  assert.deepEqual((await client.ping('probe')).toString(), 'probe');
  assert.equal(client.circuitState, 'closed');
});

test('large responses honor socket backpressure', async (t) => {
  const { client, server } = await fixture(t, {
    socketHighWaterMark: 256,
  }, {
    poolSize: 1,
    socketHighWaterMark: 256,
    requestTimeout: 4000,
  });
  const payload = Buffer.alloc(128 * 1024, 0x5a);
  const responses = await Promise.all(Array.from({ length: 8 }, () => client.ping(payload)));
  for (const response of responses) assert.deepEqual(response, payload);
  assert.ok(server.stats().bytesWritten >= 8 * payload.length);
});

test('graceful shutdown drains active handlers and client close rejects pending calls', async (t) => {
  let release;
  let entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const waiting = new Promise((resolve) => { entered = resolve; });
  const { client, server } = await fixture(t, {
    gracefulTimeout: 1000,
    handlers: {
      PING: async (payload) => {
        if (payload.toString() === 'wait') {
          entered();
          await gate;
        }
        if (payload.toString() === 'forever') await gate;
        return payload;
      },
    },
  }, { poolSize: 1 });
  const active = client.ping('wait', { retries: 0 });
  await waiting;
  const closing = server.close();
  await delay(20);
  release();
  assert.deepEqual((await active).toString(), 'wait');
  await closing;

  const restarted = new RPCServer(server.store, {
    handlers: {
      PING: async (payload, { signal }) => {
        if (payload.toString() === 'forever') {
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        }
        return payload;
      },
    },
  });
  await restarted.listen(server.port);
  t.after(() => restarted.close());
  const pending = client.ping('forever', { retries: 0 });
  await delay(10);
  await client.close();
  await assert.rejects(pending, RPCClientClosedError);
  assert.equal(client.closed, true);
  await client.close();
});

test('close during connection establishment rejects requests as client-closed', async (t) => {
  const { server } = await fixture(t);
  const client = new RPCClient({ port: server.port, retries: 0 });
  t.after(() => client.close());
  const rejection = assert.rejects(client.ping(), RPCClientClosedError);
  await client.close();
  await rejection;
  assert.equal(client.closed, true);
  assert.equal(client.inFlight, 0);
});

test('truncated operation payloads are rejected as bad requests', async (t) => {
  const { client } = await fixture(t);
  await assert.rejects(client.request(OP_BATCH, Buffer.from([0, 0, 0])), (error) => {
    assert.ok(error instanceof RPCRemoteError);
    assert.equal(error.remoteCode, 'BAD_REQUEST');
    return true;
  });
  assert.deepEqual((await client.ping('healthy')).toString(), 'healthy');
});

test('duplicate in-flight stream IDs cannot overwrite active requests', async (t) => {
  const { client, server } = await fixture(t);
  const first = encodeFrame(901, OP_PING, 'first');
  const duplicate = encodeFrame(901, OP_PING, 'duplicate');
  const rejected = await rawRequest(server.port, Buffer.concat([first, duplicate]));
  assert.equal(rejected.error, true);
  assert.match(rejected.payload.toString(), /Duplicate in-flight RPC stream ID/);
  assert.deepEqual((await client.ping('unaffected')).toString(), 'unaffected');
});

test('a remote error completes a half-open probe without wedging the circuit', async (t) => {
  const { store, server, client } = await fixture(t, {}, {
    poolSize: 1,
    retries: 0,
    failureThreshold: 1,
    circuitResetTimeout: 30,
  });
  await server.close();
  await assert.rejects(client.ping('offline'), RPCConnectionError);
  assert.equal(client.circuitState, 'open');
  await delay(40);
  const restarted = new RPCServer(store, {
    handlers: {
      PING: async (payload) => {
        if (payload.toString() === 'expected-error') {
          throw Object.assign(new Error('Expected remote failure'), { code: 'EXPECTED_ERROR' });
        }
        return payload;
      },
    },
  });
  await restarted.listen(server.port);
  t.after(() => restarted.close());
  await assert.rejects(client.ping('expected-error'), (error) => {
    assert.ok(error instanceof RPCRemoteError);
    assert.equal(error.remoteCode, 'EXPECTED_ERROR');
    return true;
  });
  assert.equal(client.circuitState, 'closed');
  assert.deepEqual((await client.ping('after-error')).toString(), 'after-error');
});

test('a local protocol failure releases a half-open probe for the next request', async (t) => {
  const { store, server, client } = await fixture(t, {}, {
    poolSize: 1,
    retries: 0,
    failureThreshold: 1,
    circuitResetTimeout: 30,
    maxFrameSize: MIN_FRAME_SIZE + 4,
  });
  await server.close();
  await assert.rejects(client.ping(), RPCConnectionError);
  await delay(40);
  const restarted = new RPCServer(store);
  await restarted.listen(server.port);
  t.after(() => restarted.close());
  await assert.rejects(client.ping('12345'), RPCProtocolError);
  assert.equal(client.circuitState, 'half-open');
  assert.deepEqual((await client.ping()).toString(), 'PONG');
  assert.equal(client.circuitState, 'closed');
});
