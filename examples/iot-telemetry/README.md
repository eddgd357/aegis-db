# AegisDB IoT telemetry demo

This runnable example stores sensor samples in AegisDB, creates completed-window rollups, prunes expired blocks, and evaluates PromQL threshold alerts. It uses Node.js built-ins and AegisDB source modules only.

## Quickstart

Use Node.js 24 or newer. From the repository root, run:

```sh
node examples/iot-telemetry/server.mjs
```

The server listens on `http://127.0.0.1:3001` and persists data in `./iot-data`. Set `HOST`, `PORT`, or `IOT_DATA_DIR` to change those values. Stop it with Ctrl+C; `SIGINT` and `SIGTERM` close HTTP traffic and flush the database.

Ingest two temperature readings for one sensor:

```sh
curl -X POST http://127.0.0.1:3001/api/ingest \
  -H 'content-type: application/json' \
  -d '{"metric":"temperature","labels":{"sensor":"greenhouse-1"},"value":81.5}'

curl -X POST http://127.0.0.1:3001/api/ingest \
  -H 'content-type: application/json' \
  -d '{"metric":"temperature","labels":{"sensor":"greenhouse-1"},"value":82.1}'
```

The default `high-temperature` rule evaluates `temperature > 80`. Check its state and query raw samples (the timestamps below are milliseconds):

```sh
curl http://127.0.0.1:3001/api/alerts
curl 'http://127.0.0.1:3001/api/query?metric=temperature&labels=%7B%22sensor%22%3A%22greenhouse-1%22%7D&start=0&end=4102444800000'
```

Use `query` instead of `metric` for a PromQL range query, with `start`, `end`, and `step` in milliseconds:

```sh
curl 'http://127.0.0.1:3001/api/query?query=temperature%20%3E%2080&start=0&end=4102444800000&step=60000'
```

Add `resolutionMs=60000` to a metric query to read one-minute rollups. Each rollup series has a `__rollup__` label such as `avg`, `min`, or `max`.

## Rollups, retention, and alerts

By default, raw samples are retained for one day. Every completed 60-second bucket receives `avg`, `min`, and `max` rollups, retained for 30 days. Ingestion automatically updates rollups and alert states; a late sample rebuilds its affected bucket so aggregate values stay accurate. Retention removes expired persistent blocks, and explicit maintenance first flushes the head block.

Embed the service to configure these policies and inject a deterministic clock:

```js
import { TelemetryService } from './examples/iot-telemetry/telemetry-service.mjs';

let now = 120_000;
const telemetry = await TelemetryService.open('./iot-data', {
  now: () => now,
  retentionMs: 60 * 60 * 1000,
  rollups: [{
    resolutionMs: 60_000,
    retentionMs: 7 * 24 * 60 * 60 * 1000,
    aggregations: ['avg', 'min', 'max', 'sum', 'count'],
  }],
  alerts: [
    { name: 'hot-sensor', expression: 'temperature{sensor="greenhouse-1"} > 80' },
    { name: 'low-battery', metric: 'battery_percent', operator: '<', threshold: 20 },
  ],
});

await telemetry.ingest('temperature', { sensor: 'greenhouse-1' }, 1_000, 82);
await telemetry.ingest('temperature', { sensor: 'greenhouse-1' }, 2_000, 84);
console.log(await telemetry.getAlerts());
console.log(await telemetry.query('temperature', { sensor: 'greenhouse-1' }, 0, now, {
  resolutionMs: 60_000,
}));
await telemetry.close();
```

A bucket is downsampled only after its end passes the injected clock. Raw and rollup data, completed-bucket checkpoints, and alert firing timestamps survive restart. `runRollups()`, `pruneRetention()`, `maintain()`, and `evaluateAlerts()` also accept an explicit `{ time }` for deterministic batch processing.

## HTTP endpoints

- `POST /api/ingest`: accepts one sample, an array, or `{ "samples": [...] }`. Each sample has `metric`, optional `labels`, optional `timestamp`/`ts`, and numeric `value`.
- `GET /api/query`: accepts `metric` with optional JSON `labels` and `resolutionMs`, or a PromQL `query`/`expression`; both forms require `start` and `end`. PromQL queries also accept `step`. `/api/range` and `/api/query/range` are aliases.
- `GET /api/alerts`: evaluates and returns every configured alert; optional `time` overrides the clock. `POST /api/alerts/evaluate` accepts `{ "time": ... }`.
- `POST /api/rollups`, `/api/retention`, and `/api/maintenance`: accept `{ "time": ... }` and run the named operation.
- `GET /api/stats`, `/healthz`, and `/`: expose service statistics, health, and the endpoint list.

Errors return JSON with `error` and `code` fields. Run the focused verification suite with:

```sh
node --test tests/example-iot-telemetry.test.mjs tests/docs.test.mjs
```
