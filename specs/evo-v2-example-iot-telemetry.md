# Evolution Task: Runnable IoT Telemetry Demo

Inspect `src/engine/aegis-engine.mjs`, `src/tsdb/tsdb.mjs`, `src/query/promql-executor.mjs`, and `examples/game-backend/` for conventions.
Create `examples/iot-telemetry/`:
- `examples/iot-telemetry/telemetry-service.mjs`: manages sensor ingestion, automatic downsampling rollups, retention pruning, and PromQL threshold alert evaluation with deterministic injectable clock.
- `examples/iot-telemetry/server.mjs`: lightweight HTTP server exposing ingest, range query, alert status, and clean SIGINT/SIGTERM shutdown.
- `examples/iot-telemetry/README.md`: concise plain-language quickstart.
- `tests/example-iot-telemetry.test.mjs`: verifies ingest, rollup accuracy, alert firing/clearing, restart persistence, and HTTP endpoints.
- Do NOT touch `.github/`, `scripts/`, or `benchmarks/REPORT.md`. Ensure `tests/docs.test.mjs` and `npm test` pass 100%.