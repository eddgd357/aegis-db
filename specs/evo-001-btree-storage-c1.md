# Evolution Task: B+Tree Storage Engine (Cycle 1)

Read `ARCHITECTURE.md`, `src/storage/crc32.mjs`, and `src/storage/lsm-store.mjs`.

Implement a page-oriented zero-dependency B+Tree engine in `src/btree/`:
- `src/btree/page-file.mjs`: fixed 4 KiB slotted pages with CRC32C checksums, free-list page allocator, header magic, and atomic flush/fsync.
- `src/btree/buffer-pool.mjs`: LRU-K / Clock buffer pool manager with pin/unpin refcounts, dirty page tracking, flush-all, and hit/miss telemetry.
- `src/btree/btree.mjs`: full B+Tree with internal/leaf node splits, merges/redistribution on delete, sibling leaf pointers for fast range scans, prefix-safe binary key comparison, and crash-safe metadata root page.
- `tests/btree.test.mjs`: differential tests comparing B+Tree against both a reference `Map` and `LSMStore` over 10,000+ randomized put/overwrite/delete/range/reopen operations, plus buffer-pool eviction stress and corrupted page rejection.

Run `node --test tests/btree.test.mjs` until exit code 0.