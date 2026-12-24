import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  TelemetryService,
  TelemetryServiceError,
} from '../examples/iot-telemetry/telemetry-service.mjs';
import {
  TelemetryServer,
  createTelemetryServer,
  startTelemetryServer,
} from '../examples/iot-telemetry/server.mjs';

/** @param {import('node:test').TestContext} t @param {string} prefix */
async function temporaryDirectory(t, prefix = 'aegis-iot-') {
  const directory = await fs.mkdtemp(join(tmpdir(), prefix));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {import('node:test').TestContext} t @param {object} [options] */
async function serviceFixture(t, options = {}) {
  const directory = await temporaryDirectory(t);
  const services = new Set();
  t.after(async () => {
    for (const service of services) await service.close();
  });
  return {
    directory,
    async open(extra = {}) {
      const service = await TelemetryService.open(directory, {
        syncOnWrite: false,
        ...options,
        ...extra,
      });
      services.add(service);
      return service;
    },
  };
}

/** @param {import('../examples/iot-telemetry/telemetry-service.mjs').TelemetryService} service @param {object} [labels] */
async function rollupValues(service, labels = {}) {
  const series = await service.query('temperature', labels, 0, 100_000, { resolutionMs: 10_000 });
  return Object.fromEntries(series.map((entry) => [
    entry.labels.__rollup__,
    entry.samples.map((sample) => [sample.timestamp, sample.value]),
  ]));
}

/** @param {string} base @param {string} method @param {string} path @param {unknown} [body] */
async function request(base, method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text.length === 0 ? null : JSON.parse(text),
  };
}

test('ingest validates samples and automatically computes accurate completed-bucket rollups', async (t) => {
  let now = 12_000;
  const fixture = await serviceFixture(t, {
    now: () => now,
    retentionMs: Number.POSITIVE_INFINITY,
    rollups: [{
      resolutionMs: 10_000,
      retentionMs: Number.POSITIVE_INFINITY,
      aggregations: ['avg', 'min', 'max', 'sum', 'count'],
    }],
    alerts: false,
  });
  const service = await fixture.open();
  assert.equal(await service.ingestBatch([
    { metric: 'temperature', labels: { sensor: 'a' }, timestamp: 1_000, value: 10 },
    { metric: 'temperature', labels: { sensor: 'a' }, timestamp: 2_000, value: 20 },
    { metric: 'temperature', labels: { sensor: 'a' }, timestamp: 11_000, value: 30 },
  ]), 3);

  const raw = await service.query('temperature', { sensor: 'a' }, 0, 20_000);
  assert.deepEqual(raw[0].samples, [
    { timestamp: 1_000, value: 10 },
    { timestamp: 2_000, value: 20 },
    { timestamp: 11_000, value: 30 },
  ]);
  assert.deepEqual(await rollupValues(service), {
    avg: [[0, 15]],
    min: [[0, 10]],
    max: [[0, 20]],
    sum: [[0, 30]],
    count: [[0, 2]],
  });

  await service.ingest('temperature', { sensor: 'a' }, 3_000, 40);
  assert.deepEqual(await rollupValues(service), {
    avg: [[0, 70 / 3]],
    min: [[0, 10]],
    max: [[0, 40]],
    sum: [[0, 70]],
    count: [[0, 3]],
  });

  now = 20_000;
  const blocks = await service.runRollups();
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].resolutionMs, 10_000);
  assert.deepEqual((await rollupValues(service)).avg, [[0, 70 / 3], [10_000, 30]]);
  assert.deepEqual(await service.runRollups(), []);

  assert.throws(() => service.ingest('temperature', {}, 21_000, Number.NaN), /finite number/u);
  assert.throws(() => service.ingest('', {}, 21_000, 1), /non-empty string/u);
  await assert.rejects(service.queryRange('temperature', { start: 2, end: 1, step: 1 }), /must not exceed/u);
  assert.equal(service.closed, false);
});

test('independent series and concurrent writes retain all sensor data', async (t) => {
  let now = 15_000;
  const fixture = await serviceFixture(t, {
    now: () => now,
    rollups: [{ resolutionMs: 10_000, retentionMs: 100_000, aggregations: ['avg'] }],
    alerts: false,
  });
  const service = await fixture.open();
  await Promise.all([
    service.ingest('temperature', { sensor: 'a' }, 1_000, 10),
    service.ingest('temperature', { sensor: 'b' }, 1_000, 30),
    service.ingest('temperature', { sensor: 'a' }, 2_000, 20),
    service.ingest('temperature', { sensor: 'b' }, 2_000, 50),
  ]);
  const series = await service.query('temperature', {}, 0, 2_000, { resolutionMs: 10_000 });
  assert.equal(series.length, 2);
  assert.deepEqual(series.map((entry) => [entry.labels.sensor, entry.samples[0].value]), [
    ['a', 15],
    ['b', 40],
  ]);
  assert.equal((await service.query('temperature', { sensor: 'a' }, 0, 2_000))[0].samples.length, 2);
  const stats = await service.stats();
  assert.equal(stats.completedRollups, 2);
  assert.equal(stats.firingAlerts, 0);
});

test('PromQL threshold alerts fire, retain their start time, and clear deterministically', async (t) => {
  let now = 1_000;
  const fixture = await serviceFixture(t, {
    now: () => now,
    rollups: false,
    alerts: [
      { name: 'hot', expression: 'temperature{sensor="a"} > 80' },
      { name: 'low-battery', metric: 'battery_percent', operator: '<', threshold: 20 },
    ],
  });
  const service = await fixture.open();
  assert.deepEqual(service.getAlerts().map((alert) => alert.state), ['inactive', 'inactive']);

  await service.ingest('temperature', { sensor: 'a' }, 1_000, 90);
  let [hot, battery] = service.alertStatus();
  assert.equal(hot.firing, true);
  assert.equal(hot.since, 1_000);
  assert.equal(hot.evaluatedAt, 1_000);
  assert.equal(hot.series[0].value[1], '90');
  assert.equal(battery.firing, false);

  now = 2_000;
  await service.evaluateAlerts();
  assert.equal(service.getAlerts()[0].since, 1_000);
  await service.ingest('temperature', { sensor: 'a' }, 2_000, 70);
  hot = service.getAlerts()[0];
  assert.equal(hot.state, 'inactive');
  assert.equal(hot.since, null);
  assert.deepEqual(hot.series, []);

  await service.ingest({ metric: 'battery_percent', labels: { sensor: 'a' }, timestamp: 2_000, value: 15 });
  assert.equal(service.getAlerts()[1].firing, true);
  await service.ingest('temperature', { sensor: 'a' }, 2_000, 85);
  assert.equal(service.getAlerts()[0].since, 2_000);

  now = 400_000;
  await service.evaluateAlerts();
  assert.deepEqual(service.getAlerts().map((alert) => alert.firing), [false, false]);
  assert.throws(() => service.evaluateAlerts(Number.NaN), /safe integer/u);
});

test('restart preserves raw samples, rollups, rollup checkpoints, and alert timestamps', async (t) => {
  let now = 11_000;
  const options = {
    now: () => now,
    retentionMs: 100_000,
    rollups: [{ resolutionMs: 10_000, retentionMs: 100_000, aggregations: ['avg', 'count'] }],
    alerts: [{ name: 'hot', expression: 'temperature > 80' }],
  };
  const fixture = await serviceFixture(t, options);
  let service = await fixture.open();
  await service.ingest('temperature', { sensor: 'a' }, 1_000, 90);
  assert.equal(service.getAlerts()[0].since, 11_000);
  await service.close();

  service = await fixture.open();
  assert.equal((await service.query('temperature', {}, 0, 2_000))[0].samples[0].value, 90);
  assert.deepEqual((await rollupValues(service)).avg, [[0, 90]]);
  assert.deepEqual((await rollupValues(service)).count, [[0, 1]]);
  assert.equal(service.getAlerts()[0].firing, true);
  assert.equal(service.getAlerts()[0].since, 11_000);
  assert.deepEqual(await service.runRollups(), []);
  assert.equal((await service.stats()).completedRollups, 1);

  now = 12_000;
  await service.ingest('temperature', { sensor: 'a' }, 11_000, 70);
  assert.equal(service.getAlerts()[0].firing, false);
  await service.close();
  service = await fixture.open();
  assert.equal((await service.query('temperature', {}, 0, 20_000))[0].samples.length, 2);
  assert.deepEqual(await service.runRollups(), []);
});

test('retention prunes raw and rollup blocks according to their independent tiers', async (t) => {
  let now = 1_000;
  const fixture = await serviceFixture(t, {
    now: () => now,
    retentionMs: 10_000,
    rollups: [{ resolutionMs: 1_000, retentionMs: 100_000, aggregations: ['avg'] }],
    alerts: false,
  });
  const service = await fixture.open();
  await service.ingest('temperature', { sensor: 'a' }, 1_000, 10);
  await service.flush();

  now = 20_000;
  await service.ingest('temperature', { sensor: 'a' }, 19_000, 20);
  assert.ok((await service.stats()).lastMaintenance.pruned.length >= 1);
  assert.deepEqual(await service.pruneRetention(), []);
  const raw = await service.query('temperature', {}, 0, 20_000);
  assert.deepEqual(raw[0].samples, [{ timestamp: 19_000, value: 20 }]);
  const rollups = await service.query('temperature', {}, 0, 20_000, { resolutionMs: 1_000 });
  assert.deepEqual(rollups[0].samples, [
    { timestamp: 1_000, value: 10 },
    { timestamp: 19_000, value: 20 },
  ]);

  now = 200_000;
  await service.maintain();
  assert.deepEqual(await service.query('temperature', {}, 0, 200_000), []);
  assert.deepEqual(await service.query('temperature', {}, 0, 200_000, { resolutionMs: 1_000 }), []);
});

test('configuration and closed-service errors are explicit', async (t) => {
  const directory = await temporaryDirectory(t);
  await assert.rejects(TelemetryService.open(directory, {
    rollups: [{ resolutionMs: 0 }],
  }), /positive safe integer/u);
  await assert.rejects(TelemetryService.open(directory, {
    alerts: [{ name: 'bad', metric: 'temperature', operator: '~', threshold: 1 }],
  }), /invalid operator/u);
  const service = await TelemetryService.open(directory, { syncOnWrite: false, alerts: false });
  await service.close();
  await service.close();
  assert.throws(() => service.getAlerts(), (error) => {
    assert.ok(error instanceof TelemetryServiceError);
    assert.equal(error.code, 'SERVICE_CLOSED');
    return true;
  });
  assert.throws(() => service.ingest('temperature', {}, 0, 1), /closed/u);
});

test('HTTP endpoints expose ingestion, raw and PromQL ranges, alerts, maintenance, and errors', async (t) => {
  const directory = await temporaryDirectory(t, 'aegis-iot-http-');
  let now = 61_000;
  const demo = await startTelemetryServer({
    directory,
    port: 0,
    service: {
      now: () => now,
      syncOnWrite: false,
      rollups: [{ resolutionMs: 60_000, retentionMs: 1_000_000, aggregations: ['avg'] }],
    },
    server: { maxBodyBytes: 1024 },
  });
  t.after(() => demo.close());

  const root = await request(demo.server.url, 'GET', '/');
  assert.equal(root.status, 200);
  assert.ok(root.body.endpoints.includes('POST /api/ingest'));
  assert.equal((await request(demo.server.url, 'GET', '/healthz')).body.healthy, true);

  const ingested = await request(demo.server.url, 'POST', '/api/ingest', {
    metric: 'temperature', labels: { sensor: 'a' }, timestamp: 1_000, value: 90,
  });
  assert.equal(ingested.status, 201);
  assert.equal(ingested.body.sample.value, 90);
  assert.equal(ingested.body.alerts[0].firing, true);

  const labels = encodeURIComponent(JSON.stringify({ sensor: 'a' }));
  const raw = await request(demo.server.url, 'GET', `/api/query?metric=temperature&labels=${labels}&start=0&end=1000`);
  assert.equal(raw.status, 200);
  assert.equal(raw.body.series[0].samples[0].value, 90);
  const rollup = await request(demo.server.url, 'GET', '/api/query?metric=temperature&start=0&end=1000&resolutionMs=60000');
  assert.equal(rollup.body.series[0].samples[0].value, 90);

  const expression = encodeURIComponent('temperature{sensor="a"} > 80');
  const range = await request(demo.server.url, 'GET', `/api/range?query=${expression}&start=1000&end=1000&step=1000`);
  assert.equal(range.status, 200);
  assert.equal(range.body.resultType, 'matrix');
  assert.equal(range.body.result[0].values[0][1], '90');
  assert.equal((await request(demo.server.url, 'GET', '/api/alerts?time=1000')).body.firing, 1);

  const batch = await request(demo.server.url, 'POST', '/api/ingest', {
    samples: [
      { metric: 'temperature', labels: { sensor: 'a' }, timestamp: 2_000, value: 70 },
      { metric: 'battery_percent', labels: { sensor: 'a' }, timestamp: 2_000, value: 99 },
    ],
  });
  assert.equal(batch.body.count, 2);
  assert.equal(batch.body.alerts[0].firing, false);
  assert.equal((await request(demo.server.url, 'GET', '/api/alerts')).body.firing, 0);
  assert.equal((await request(demo.server.url, 'GET', '/api/stats')).body.rollupRules[0].resolutionMs, 60_000);
  assert.deepEqual((await request(demo.server.url, 'POST', '/api/rollups', { time: 61_000 })).body.rollups, []);
  assert.deepEqual((await request(demo.server.url, 'POST', '/api/retention', { time: 61_000 })).body.pruned, []);

  assert.equal((await request(demo.server.url, 'POST', '/api/ingest', '{broken')).body.code, 'INVALID_JSON');
  assert.equal((await request(demo.server.url, 'POST', '/api/ingest', {
    metric: 'temperature', value: Number.POSITIVE_INFINITY,
  })).body.code, 'INVALID_VALUE');
  assert.equal((await request(demo.server.url, 'GET', '/api/query?metric=temperature&start=0')).body.code, 'INVALID_RANGE');
  assert.equal((await request(demo.server.url, 'GET', '/api/query?query=temperature&start=bad&end=1')).body.code, 'INVALID_PARAMETER');
  assert.equal((await request(demo.server.url, 'DELETE', '/api/alerts')).status, 405);
  assert.equal((await request(demo.server.url, 'GET', '/missing')).status, 404);
  const options = await fetch(`${demo.server.url}/healthz`, { method: 'OPTIONS' });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('access-control-allow-origin'), '*');

  await demo.server.close();
  assert.equal(demo.service.closed, false);
  await demo.service.ingest('temperature', {}, 3_000, 1);
  await assert.rejects(fetch(`${demo.server.url}/healthz`));
});

test('server factory and direct listener validate ownership and close idempotently', async (t) => {
  const fixture = await serviceFixture(t, { alerts: false, rollups: false });
  const service = await fixture.open();
  const server = createTelemetryServer(service);
  assert.ok(server instanceof TelemetryServer);
  await server.listen(0);
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/u);
  assert.equal(server.address().port, server.port);
  await Promise.all([server.close(), server.close()]);
  await assert.rejects(server.listen(0), /closed/u);
});
