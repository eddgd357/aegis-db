# Deep Security, Correctness & Resource-Leak Audit

## Scope and method

Reviewed every module under `src/storage/`, `src/tsdb/`, `src/query/`, `src/raft/`, `src/server/`, and `src/cli/` against the requirements in `specs/24-audit.md`. The review covered binary boundaries, buffer ownership, SQL NULL behavior, crash-safe file replacement, Windows handle lifetimes, user-controlled keys and patterns, decoder limits, concurrency, timers, sockets, and error-path cleanup. All fixes use Node.js built-ins only.

Each finding below includes its severity, final source location, root cause, and applied fix. Targeted regressions are in `tests/audit-regressions.test.mjs`.

## Findings and fixes

| ID | Severity | Location | Root cause | Fix applied |
|---|---|---|---|---|
| A01 | High | `src/storage/wal.mjs:204` | `decodeRecord()` returned views into the caller's encoded buffer, so later input mutation changed recovered keys and values. | Copy every decoded key/value field before returning it. |
| A02 | High | `src/storage/wal.mjs:26`, `src/storage/wal.mjs:632`, `src/storage/wal.mjs:811` | WAL recovery read an entire file and accumulated logical records without byte limits, allowing excessive allocation on damaged or hostile files. | Added configurable 256 MiB file and 64 MiB record defaults, pre-read size checks, and per-fragment accounting with `record-size-exceeded` diagnostics. |
| A03 | High | `src/storage/sstable.mjs:26`, `src/storage/sstable.mjs:411` | Deflate blocks had no expanded-size limit, permitting decompression bombs before block validation. | Cap inflated blocks at 64 MiB and surface failures as `SSTableFormatError`. |
| A04 | Medium | `src/storage/sstable.mjs:1105`, `src/storage/versionset.mjs:57` | Frozen metadata objects still exposed mutable `Buffer` instances; callers could corrupt reader and Version key bounds. | Return defensive copies from reader metadata/min/max accessors and Version file key accessors. |
| A05 | High | `src/storage/manifest.mjs:435` | A failed manifest write or `CURRENT` swap left an unreferenced new manifest behind, which could be mistaken for a valid generation during manual recovery. | Remove the new manifest when publication fails, while retaining it after a successful pointer swap. |
| A06 | High | `src/storage/lsm-store.mjs:966` | `CHECKPOINT` was renamed without first syncing its contents, leaving metadata durability dependent on page-cache flushing. | Write `CHECKPOINT` through a temporary handle, `fsync`, close, rename, and sync the destination directory. |
| A07 | High | `src/storage/compaction.mjs:679`, `src/storage/compaction.mjs:959` | A picked Version was released before its queued compaction acquired a reference, allowing obsolete input deletion in the gap. | Transfer the picked reference into the compaction job and release it inside the run before obsolete-file cleanup. |
| A08 | Medium | `src/storage/mvcc.mjs:598` | A non-deadlock wait-graph exception left a queued lock request and wait edge behind. | Remove the failed request and clean its lock record before rethrowing. |
| A09 | High | `src/tsdb/compression.mjs:358`, `src/tsdb/compression.mjs:548`, `src/tsdb/compression.mjs:1424` | Timestamp, float, and Simple8b decoders trusted serialized counts and allocated huge arrays before proving enough input existed. | Validate minimum encoded bits/available words before allocating output arrays. |
| A10 | High | `src/tsdb/index.mjs:581`, `src/tsdb/index.mjs:774` | The regex length cap did not prevent catastrophic nested repetition, repeated ambiguous alternation, or backreferences. | Reject unsafe repeated groups and backreferences before compilation; retain cache and length limits. |
| A11 | Critical | `src/tsdb/block.mjs:98` | Inverted-index JSON used normal objects for arbitrary label names/values. `__proto__` labels wrote into `Object.prototype` during block creation. | Use null-prototype objects for both levels of serialized label maps and verify block round trips with hostile labels. |
| A12 | High | `src/tsdb/tsdb.mjs:230`, `src/tsdb/tsdb.mjs:246`, `src/tsdb/tsdb.mjs:457` | Reset failures retained a stale closed handle; close skipped `close()` after `sync()` failed; replay validation failures leaked the open WAL. | Clear handles before fallible operations, always close on close failure, close on open/replay failure, and preserve retry-safe state. |
| A13 | High | `src/tsdb/tsdb.mjs:570` | A block was published in memory before WAL reset; reset failure could leave duplicate visible data and an orphan block on retry. | Reset first, remove the unreferenced block on reset failure, then publish and clear the head. |
| A14 | High | `src/query/executor.mjs:72` | Arbitrary column names were assigned into normal objects, so `__proto__` changed prototypes instead of creating a column. | Store columns and null masks in null-prototype objects. |
| A15 | High | `src/query/executor.mjs:262`, `src/query/executor.mjs:467`, `src/query/executor.mjs:975` | Bigints were converted to doubles for comparisons and index keys, causing ordering errors and distinct-key collisions beyond 53 bits. Integer casts also accepted unsafe values. | Compare integral numeric values with `BigInt`, reject out-of-range bigint keys, and require safe integer casts. |
| A16 | High | `src/query/executor.mjs:1005` | SQL `LIKE` compiled repeated `%` wildcards into a backtracking regex, enabling exponential matching on adversarial patterns. | Replace regex evaluation with a code-point-aware linear wildcard matcher, including `ESCAPE` semantics. |
| A17 | High | `src/query/executor.mjs:1210`, `src/query/executor.mjs:1240` | Multi-row INSERT/UPDATE validated keys only against persisted rows; collisions among pending rows could be coalesced by the write batch and violate primary/unique constraints. | Track pending primary keys and per-index unique keys for the entire statement and reject collisions before writing. |
| A18 | High | `src/server/resp-server.mjs:71` | RESP glob patterns with repeated `*` wildcards were evaluated by a backtracking regex. | Compile glob tokens and match them with a linear wildcard algorithm supporting escapes, classes, ranges, negation, and Unicode. |
| A19 | High | `src/raft/multi-raft.mjs:233` | Arbitrary MVCC keys were assigned into a normal object; `__proto__` did not round-trip as a normal own property. | Define each user key explicitly as an enumerable own property while preserving a plain-object result. |
| A20 | Medium | `src/raft/raft.mjs:36`, `src/raft/raft.mjs:514` | Non-finite node IDs were accepted, and non-contiguous AppendEntries could append gaps or misordered entries into the log. | Require finite numeric IDs and validate contiguous entry indices before changing the log. |
| A21 | Medium | `src/server/http-server.mjs:704`, `src/server/http-server.mjs:892` | Server shutdown marked SSE clients closed without invoking their listener-removal routine. | Store and invoke the same idempotent close function used by disconnects, clearing timers and all request/socket/response listeners. |

No Critical, High, or Medium finding remains open in the reviewed code.

## Remaining known limits

- Regex protection is intentionally conservative: some valid patterns that repeat a group containing alternation or another quantifier are rejected. Applications needing those patterns should rewrite them into an accepted, unambiguous form.
- WAL file/record limits and SSTable's 64 MiB inflation ceiling are deliberate resource ceilings. WAL limits can be configured per reader; unusually large legitimate SSTable blocks require a format/policy change rather than silently removing the ceiling.
- WAL recovery still reads the accepted file into memory. The new file-size check bounds that allocation, but streaming recovery would be needed for substantially larger logs.
- Linearizability checking remains exponential in adversarial histories and recursive for long chains; its existing `maxSteps` budget reports exhaustion but cannot guarantee a verdict for every large history.
- Snapshot chunks and simulator messages are trusted in-process inputs. They are not authenticated network messages; production transport would need independent message authentication and aggregate snapshot-size limits.
- CLI inspection commands accept explicit local filesystem paths by design. HTTP KV paths map to database keys and do not expose host files. Dashboard title text is HTML-escaped and dynamic browser values use text/DOM-safe rendering.

## Regression coverage

`tests/audit-regressions.test.mjs` contains 24 focused tests covering:

- buffer ownership, decoder limits, decompression bombs, and compressed-count allocation attacks;
- metadata immutability, manifest/checkpoint durability, and compaction/lock reference cleanup;
- regex and wildcard ReDoS payloads, prototype-pollution labels/columns/keys, and special numeric boundaries;
- TSDB WAL sync/open/replay failure cleanup, SQL three-valued NULL logic, and pending constraint collisions;
- malformed Raft appends and complete SSE shutdown cleanup.

## Verification

- `node --test tests/audit-regressions.test.mjs`: **24/24 passed**, exit code 0.
- `npm test` (`node --test tests/**/*.test.mjs`): **447/447 passed**, 0 failed, 0 cancelled, 0 skipped, exit code 0.
- The full run completed without an open-handle hang.
