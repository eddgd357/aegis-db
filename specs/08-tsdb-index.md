# Task 08: TSDB Inverted Label Index & Compressed Posting Lists (`src/tsdb/index.mjs`)

Read `ARCHITECTURE.md`, `src/tsdb/compression.mjs`, and `package.json` first.

Implement a Prometheus-style inverted label/tag index with compressed posting lists in `src/tsdb/index.mjs`:

## Requirements
- **PostingList**:
  - Sorted unique uint32 series IDs with fast set operations: `intersect(a, b)`, `union(a, b)`, `difference(a, b)`, `add(id)`, `has(id)`, `toArray()`, `size`.
  - Delta + Varint (or hybrid bitmap/array container inspired by Roaring Bitmaps: array container for sparse <= 4096, bitset container for dense) serialization & deserialization with checksum.
- **LabelSet normalization**:
  - Canonical deterministic series key encoding (`__name__="cpu_usage",env="prod",host="a"`), sorting labels lexicographically, escaping quotes/backslashes/newlines cleanly, plus fast FNV-1a / SHA-like hash fingerprint.
- **InvertedIndex**:
  - Maps `(labelName, labelValue) -> PostingList` plus `labelName -> Set<labelValue>` and `allSeries` posting list.
  - Series lifecycle: `getOrCreateSeries(labels)` (idempotent!), `getSeriesLabels(id)`, `deleteSeries(ids)` / `compactPostings()`.
  - Full Prometheus-compatible label matchers:
    - `=` exact match
    - `!=` negation (including series lacking the label!)
    - `=~` anchored regex match (with compiled regex cache & ReDoS length guard)
    - `!~` negated regex match
  - Query planner for matcher conjunctions: sorts selective positive matchers first (smallest posting list cardinality) before intersecting, then applies differences/negations efficiently.
  - Metadata APIs: `labelNames()`, `labelValues(name, matchers)`, `findSeries(matchers)`, `stats()`.
- `tests/tsdb-index.test.mjs`:
  - Roaring-like container transitions (array -> bitmap -> array/serialize roundtrip) and randomized set-op (`intersect`, `union`, `difference`) differential tests against JS `Set`.
  - Label canonicalization with special characters, duplicate insertion idempotency.
  - Exact, negation, regex, negated-regex, missing-label, and empty-value matcher combinations over 10,000+ series compared against brute-force scan oracle.
  - Serialization/deserialization roundtrip and corrupted buffer rejection.

Run `node --test tests/tsdb-index.test.mjs` and ensure exit code 0.
