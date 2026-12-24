# Evolution Task: BM25 Phrase Queries, Highlighting & Fuzzy Matching

Inspect `src/search/bm25-index.mjs`, `src/search/analyzer.mjs` (or files under `src/search/`), `docs/API_REFERENCE.md`, and `tests/search-bm25.test.mjs`.
Add backward-compatible search enhancements:
1. Exact phrase queries (e.g. `searchPhrase(phrase, opts)` or quoted `"exact phrase"` handling) checking consecutive term positions accurately.
2. Snippet highlighting returning compact excerpts around matched terms with customizable markers (safe escaping, bounded length, UTF-8/Unicode safe).
3. Bounded edit-distance fuzzy term matching (Levenshtein distance <= 1 or 2) with clear candidate caps to prevent DoS.
4. Write thorough tests in `tests/bm25-phrase-highlight.test.mjs` verifying phrase ordering, persistence across reopen, highlight safety/truncation, fuzzy recall, and empty/boundary inputs.
5. Update `docs/API_REFERENCE.md` so `tests/docs.test.mjs` passes. Do NOT touch `.github/` or `scripts/`. Run `npm test` until exit code 0.