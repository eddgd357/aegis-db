# Task 21: Zero-Dependency Web Monitoring Dashboard (`src/server/dashboard.mjs`)

Read `ARCHITECTURE.md`, `src/server/http-server.mjs`, and `package.json` first.

Implement a crisp, responsive, dark/light-capable, zero-dependency single-page Web Monitoring Dashboard served directly by `src/server/dashboard.mjs` (and automatically wired into `GET /` in `src/server/http-server.mjs`):

## Requirements
- **Zero external CDN/assets**: pure inline semantic HTML5, modern CSS (grid/flexbox, custom properties, clean dark observability theme), and vanilla ES module JavaScript embedded via template builder `renderDashboardHtml({ title })`.
- **Live Panels & Visualizations (Canvas/SVG)**:
  - Overview KPI cards: QPS, P50/P95/P99 latency, LSM total SSTables & bytes, BlockCache hit rate, TSDB active series, Write Amplification, uptime & RSS memory.
  - Real-time scrolling SVG/Canvas sparkline & area charts fed by SSE `/api/v1/events` (with automatic reconnect and fallback polling).
  - **LSM Level Visualizer**: horizontal bar breakdown of `L0..L6` file counts, byte sizes, compaction scores, and one-click `Flush` / `Compact` buttons.
  - **Raft Cluster Topology Visualizer**: interactive SVG diagram rendering nodes, leader crown/ring, term numbers, commit indexes, partition states, and replication arrows.
  - **Interactive SQL & PromQL Playground**: split editor with sample query presets, `Run` and `Explain Plan` buttons, formatted result table for SQL, SVG line chart for PromQL range results, and clear error rendering.
  - **Security**: strict HTML/DOM escaping (`textContent`, never unsafely interpolating server/user strings into `innerHTML`).
- `tests/dashboard.test.mjs`:
  - Assert rendered HTML is valid, contains zero external `http://`/`https://` `<script>`/`<link>`/`<img>` tags, passes syntax validation on embedded inline JS (extract `<script>` body and parse via `new Function(...)`!), includes all required API endpoints and controls, and integrates cleanly via `GET /` on `http-server.mjs` with `text/html; charset=utf-8` and strict CSP header.

Run `node --test tests/dashboard.test.mjs` and ensure exit code 0.
