# Medium-Priority Honesty & Usability Polish (From External Review)

Address the remaining clarity and packaging gaps identified by the external review:
1. **`package.json` proper entry points**: add `"main": "./src/engine/index.mjs"` and a clean `"exports"` map (`"."`, `"./storage"`, `"./tsdb"`, `"./query"`, `"./security"`, `"./server"`, `"./ops"`) pointing to real existing index/module files (preserving zero dependencies and `"scripts.test"`). Do NOT publish to npm.
2. **Clear durability distinction** in `README.md`, `START_HERE.md`, and `aegis-start.mjs` startup banner:
   - Clearly state which components are WAL-durable on crash when `syncOnWrite: true` (**LSM KV** and **TSDB**; note `LSMStore.open()` defaults to `syncOnWrite: false` unless explicitly set, while `aegis-start.mjs` sets `true`).
   - Clearly state that auxiliary indexes (**BM25**, **Graph**, **HNSW**, **RTree**) persist on `close()` / `checkpoint()` and can lose un-checkpointed writes on abrupt `SIGKILL` / power loss unless mirrored in LSM (as `examples/game-backend/` does).
   - Clearly note `--tls` auto-generation requires system `openssl` (supplying `--key` + `--cert` does not).
   - Clearly explain the directory layout difference between CLI `--data ./dir` (direct LSM) and `AegisEngine.open('./dir')` (`./dir/lsm`).
   - Clearly state the realistic limits of RESP (JSON+base64 compatibility facade, single serial queue, non-atomic `MULTI/EXEC`), SQL (single-statement; multi-statement transactions use JS MVCC API), and Raft/Multi-Raft (in-process simulator, not multi-host networked consensus).
3. **Honest benchmark labeling** in `README.md` and `docs/showcase.html`:
   - Explicitly note YCSB quick is a small warm microbenchmark (**48 records, 100 ops**); YCSB `--full` is 2,000 records / 5,000 ops.
   - Explicitly note "Cold-disk YCSB" measures a **tiny 128 KiB internal block cache** (0.74% internal hit rate) over a ~15 MB dataset where the OS page cache is still active.
   - Always show Raft **wall-clock throughput (~1,133 commits/s)** alongside virtual-clock throughput (**12,500 v/s**).
4. **Verify**: keep every required link/phrase in `tests/docs.test.mjs` passing, keep `docs/showcase.html` 100% self-contained (zero external assets), add zero personal paths/secrets, and run `npm test` until exit code 0. Do NOT touch `.github/` or `scripts/`.