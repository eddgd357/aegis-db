# Evolution Task: Full-Text BM25 Search Engine (Cycle 5)

Read `ARCHITECTURE.md`, `src/tsdb/index.mjs`, and `src/storage/crc32.mjs`.

Implement a pure Node.js 24 full-text search engine in `src/search/`:
- `src/search/analyzer.mjs`: Unicode-aware tokenizer, lowercasing, stopword filtering, lightweight Porter-style stemmer, and ngram generator.
- `src/search/bm25-index.mjs`: positional inverted index with term frequencies, document lengths, Okapi BM25 scoring (`k1`, `b`), phrase queries (`"quick brown"`), boolean `AND`/`OR`/`NOT` queries, fuzzy Levenshtein edit-distance term expansion, snippet highlighting, and CRC32C-checked disk serialization.
- `tests/search-bm25.test.mjs`: relevance ranking tests, phrase adjacency tests, fuzzy matching, boolean logic, delete/update tombstoning, serialization roundtrip, and 5,000-document ingest/query stress test.

Run `node --test tests/search-bm25.test.mjs` until exit code 0.