import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';

import { LSMStore } from '../src/storage/lsm-store.mjs';
import { HTTPServer } from '../src/server/http-server.mjs';
import { RESPServer } from '../src/server/resp-server.mjs';
import { generateSelfSignedCert, loadTlsOptions } from '../src/security/tls.mjs';
import { startAegisApp } from '../aegis-start.mjs';

function httpsGet(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, options, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk.toString('utf8'); });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
  });
}

test('group commit coalesces concurrent syncOnWrite puts into fewer WAL fsyncs and persists across reopen', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'aegis-group-commit-'));
  let store;
  try {
    store = await LSMStore.open(dir, {
      syncOnWrite: true,
      groupCommit: true,
      groupCommitMaxBatch: 64,
      backgroundFlush: false,
      backgroundCompaction: false,
    });
    const seqs = await Promise.all(
      Array.from({ length: 32 }, (_, i) => store.put(`gk:${String(i).padStart(3, '0')}`, `val-${i}`)),
    );
    assert.equal(new Set(seqs).size, 32);
    const writes = store.stats().writes;
    assert.equal(writes.puts, 32);
    assert.ok(writes.walFsyncs < 32, `expected fewer than 32 fsyncs, got ${writes.walFsyncs}`);
    assert.ok(writes.groupCommits >= 1, 'expected at least one group commit');
    assert.ok(writes.groupCommitBatchedOps >= 2, 'expected batched operations >= 2');
    await store.close();
    store = await LSMStore.open(dir, {
      syncOnWrite: true,
      groupCommit: true,
      backgroundFlush: false,
      backgroundCompaction: false,
    });
    for (let i = 0; i < 32; i += 1) {
      const value = await store.get(`gk:${String(i).padStart(3, '0')}`);
      assert.equal(value?.toString('utf8'), `val-${i}`);
    }
  } finally {
    await store?.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('loadTlsOptions validates inline/path mutual exclusivity and minVersion', () => {
  assert.throws(() => loadTlsOptions(null), TypeError);
  assert.throws(() => loadTlsOptions({}), TypeError);
  assert.throws(() => loadTlsOptions({ key: 'a', keyPath: 'b', cert: 'c' }), TypeError);
  assert.throws(() => loadTlsOptions({ key: 'a', cert: 'c', minVersion: 'TLSv1.0' }), RangeError);
});

test('HTTPServer (HTTPS) and RESPServer (TLS) serve encrypted requests with self-signed certs', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'aegis-tls-'));
  let store;
  let httpServer;
  let respServer;
  try {
    const certInfo = generateSelfSignedCert(join(dir, 'certs'), { commonName: 'localhost' });
    store = await LSMStore.open(join(dir, 'db'), { backgroundFlush: false, backgroundCompaction: false });
    httpServer = new HTTPServer(store, {
      tls: { keyPath: certInfo.keyPath, certPath: certInfo.certPath },
    });
    await httpServer.listen(0, '127.0.0.1');
    assert.equal(httpServer.tlsEnabled, true);
    assert.equal(httpServer.protocol, 'https');
    const health = await httpsGet(`https://127.0.0.1:${httpServer.port}/healthz`, { ca: certInfo.cert });
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).healthy, true);

    respServer = new RESPServer(store, {
      tls: { keyPath: certInfo.keyPath, certPath: certInfo.certPath },
    });
    await respServer.listen(0, '127.0.0.1');
    assert.equal(respServer.tlsEnabled, true);
    assert.equal(respServer.protocol, 'rediss');
    const reply = await new Promise((resolve, reject) => {
      const socket = tls.connect({
        host: '127.0.0.1',
        port: respServer.port,
        ca: certInfo.cert,
        servername: 'localhost',
      }, () => {
        socket.write('*1\r\n$4\r\nPING\r\n');
      });
      socket.once('data', (chunk) => {
        socket.end();
        resolve(chunk.toString('utf8'));
      });
      socket.once('error', reject);
    });
    assert.equal(reply, '+PONG\r\n');
  } finally {
    await respServer?.close();
    await httpServer?.close();
    await store?.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('startAegisApp launches encrypted + auth-protected engine cleanly and closes without leaks', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'aegis-starter-'));
  let app;
  try {
    app = await startAegisApp({
      dataDir: dir,
      httpPort: 0,
      host: '127.0.0.1',
      tls: true,
      auth: true,
    });
    assert.equal(app.tlsEnabled, true);
    assert.equal(app.authEnabled, true);
    assert.ok(app.url.startsWith('https://'));
    const ca = await fs.readFile(join(dir, 'tls', 'server.cert.pem'));
    const health = await httpsGet(`${app.url}/healthz`, { ca });
    assert.equal(health.status, 200);
    const unauth = await httpsGet(`${app.url}/api/v1/stats`, { ca });
    assert.equal(unauth.status, 401);
    const authed = await httpsGet(`${app.url}/api/v1/stats`, {
      ca,
      headers: { Authorization: `Bearer ${app.adminToken}` },
    });
    assert.equal(authed.status, 200);
  } finally {
    await app?.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
