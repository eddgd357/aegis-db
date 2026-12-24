# Evolution Task: Runnable Semantic Notes Demo

Inspect `src/engine/aegis-engine.mjs`, `src/query/hybrid-query.mjs`, `src/search/bm25-index.mjs`, `src/vector/hnsw.mjs`, and `examples/game-backend/`.
Create `examples/semantic-notes/`:
- `examples/semantic-notes/notes-service.mjs`: local note storage combining BM25 keyword search + deterministic local character/ngram embedding vectors + HNSW + RRF hybrid fusion (zero external APIs or dependencies!).
- `examples/semantic-notes/server.mjs`: minimal HTTP API + clean single-page browser search UI + graceful shutdown.
- `examples/semantic-notes/README.md`: concise quickstart.
- `tests/example-semantic-notes.test.mjs`: verifies CRUD, hybrid search ranking beating single-signal on mixed queries, persistence across reopen, and HTTP routes.
- Do NOT touch `.github/`, `scripts/`, or `benchmarks/REPORT.md`. Ensure `tests/docs.test.mjs` and `npm test` pass 100%.