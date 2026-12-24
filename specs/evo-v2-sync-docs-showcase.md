# Evolution Task: Sync Documentation & Showcase

Inspect `README.md`, `ARCHITECTURE.md`, `docs/API_REFERENCE.md`, `docs/INTERNALS.md`, `docs/showcase.html`, `benchmarks/VECTOR_REPORT.md` (if present), and recent entries in `docs/EVOLUTION_LOG.md`.
- Update module counts, new submodules, new features (SQL CTEs/window functions, OpenAPI 3.1, RESP Streams, key rotation, BM25 phrases/highlights, vector benchmark, IoT & semantic-notes examples), and verified test counts accurately.
- Keep all existing required links/sections passing `tests/docs.test.mjs`, and keep zero personal paths or secrets anywhere.
- Update `docs/showcase.html` cleanly while keeping it 100% self-contained (zero external assets).
- Do NOT touch `.github/`, `scripts/`, or `tests/cli.test.mjs`. Run `npm test` until exit code 0.