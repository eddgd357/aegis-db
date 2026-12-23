# AegisDB API Reference

This reference covers the public exports in `src/` at package version `0.1.0`. Modules are ECMAScript modules and are imported by relative path; there is no package-level barrel for all subsystems. `src/storage/index.mjs` re-exports the storage modules and defaults to `LSMStore`.

## Conventions and shared types

- `Bytes` means `string | Uint8Array`; strings are UTF-8 encoded. Public storage reads return defensive `Buffer` copies unless a low-level view is explicitly identified.
- `Entry` is `[Buffer, Buffer]`. `Operation` is `{ type: 'put', key: Bytes, value: Bytes }` or `{ type: 'delete', key: Bytes }`.
- A sequence is a nonnegative JavaScript safe integer. Async methods and methods returning iterators are marked `Promise<T>`, `AsyncGenerator<T>`, or `Generator<T>`.
- Range defaults are start-inclusive and end-exclusive. `null` returned by a point read means missing or deleted. Numeric getters return `number` unless stated otherwise.
- Matchers are `{ label, operator, value }`; `name` aliases `label` and `op` aliases `operator`. Operators are `=`, `!=`, `=~`, and `!~`, and all three fields must be strings. A TSDB `Series` is `{ labels: Record<string,string>, samples: Array<{ timestamp: number, value: number }> }`; timestamps are milliseconds.
- Every exported default is the same value as the named class or function identified in its module section. Alias names are listed explicitly and have identical constructors, methods, and return types to their canonical export.

## `src/common/utils.mjs`

Internal shared helpers imported via relative ESM paths; there is no default export. These helpers have zero external dependencies and use Node.js built-ins only.

| Export | Signature and return |
|---|---|
| `assertOptions` | `(value, name) → void`; throws `TypeError` with message `` `${name} must be an object` `` unless `value` is a non-null object and not an array. |
| `toBytes` | `(value, name) → Buffer`; copies a UTF-8 `string`, `Buffer`, or `Uint8Array` into a new `Buffer`. Throws `TypeError` with message `` `${name} must be a string, Buffer, or Uint8Array` `` for any other type. |
| `syncDirectory` | `(directory) → Promise<void>`; opens the directory read-only, calls `sync()` on the handle, and closes it. Tolerates filesystem errors with codes `EPERM`, `EINVAL`, `EISDIR`, or `ENOTSUP` (platforms that do not support directory fsync) and rethrows other errors. |

## `src/storage/crc32.mjs`

| Export | Signature and return |
|---|---|
| `crc32` | `(bytes, seed = 0) → uint32`; IEEE CRC32. |
| `crc32c` | `(bytes, seed = 0) → uint32`; Castagnoli CRC32C. |
| `crc32cByte` | `(byte, seed = 0) → uint32`; incremental one-byte CRC32C. |
| `createCrc32cHasher` | `() → { update(bytes): hasher, digest(): uint32, reset(): hasher }`. |
| `maskCrc`, `unmaskCrc` | `(uint32) → uint32`; LevelDB-compatible checksum mask and inverse. |

Invalid byte inputs, seeds, and byte values throw `TypeError` or `RangeError`.

## `src/storage/skiplist.mjs`

`SkipList<K,V>` is the default and named export. `new SkipList({ maxLevel = 16, probability = 0.25, comparator = byteOrder, random = Math.random } = {})`; comparator is `(left,right) → number`.

| Member | Signature and return |
|---|---|
| Getters | `size`, `byteSize` → `number`. |
| Mutation | `set(key,value)`, `delete(key)` → list and `boolean`; `clear()` → `void`. |
| Lookup | `get(key)` → `V | undefined`; `has(key)` → `boolean`; `min()`, `max()`, `seek(key)` → `[K,V] | undefined`. |
| Iteration | `range(startKey,endKey,{ inclusiveStart = true, inclusiveEnd = false } = {})`, `entries()` → `Generator<[K,V]>`; `keys()` → `Generator<K>`; `values()` → `Generator<V>`; `[Symbol.iterator]()` is `entries()`. |

## `src/storage/bloom.mjs`

`BloomFilter` is the default and named export. `new BloomFilter(expectedItems, falsePositiveRate = 0.01)`.

| Member | Signature and return |
|---|---|
| Getters | `bitCount`, `hashCount`, `expectedItems`, `falsePositiveRate` → `number`. |
| Insert/query | `add(key)`, `addMany(iterable)` → this; `mightContain(key)` → `boolean`. |
| Estimates | `estimatedFillRatio()`, `estimatedFalsePositiveRate()` → `number`. |
| Binary | `serialize()` → `Uint8Array`; static `deserialize(bytes)` → `BloomFilter`; static `build(keys, falsePositiveRate = 0.01)` → `BloomFilter`. |

Malformed serialization raises `RangeError` or `Error` for checksum/header/canonical-form failures.

## `src/storage/wal.mjs`

Constants: `BLOCK_SIZE = 32768`, `HEADER_SIZE = 7`, and fragment tags `FULL = 1`, `FIRST = 2`, `MIDDLE = 3`, `LAST = 4`.

| Export | Signature and return |
|---|---|
| `encodePut` | `(seq,key,value) → Buffer`; `encodeDelete(seq,key) → Buffer`. |
| `encodeBatch` | `(baseSeq, operations) → Buffer`. |
| `decodeRecord` | `(bytes) → { type:'put', seq, key, value } | { type:'delete', seq, key } | { type:'batch', seq, ops }`; nested batch operations have sequences `seq + index`. |

`new WALWriter(path, { syncOnWrite = false, maxFileSize = Infinity } = {})`: `open()` and `rotate(newPath)` → `Promise<this>`; `append(payload)` → `Promise<{offset,blockNumber,bytesWritten}>`; `appendBatch(iterable)` → `Promise<writeResult[]>`; `sync()`, `close()` → `Promise<void>`. Getters `path` → `string`, `size`, `maxFileSize` → `number`, and `shouldRotate`, `isFull`, `closed` → `boolean`. A failed rotation or close retains the previous open handle so the operation can be retried.

`new WALReader(path, { strict = false, maxFileSize = 256 MiB, maxRecordSize = 64 MiB } = {})`. `readAll({ strict } = {})` and `readAllSync()` return a `Buffer[]` decorated with `records`, `diagnostics`, and the diagnostic fields `corruptedOffset`, `validOffset`, `fileSize`, `recoveredRecords`, `droppedFragments`, `reason`. `truncateToValid()` and `truncateToValidSync()` return diagnostics plus `{ truncated, size }` (the first is a `Promise`). `strict: true` throws `WALCorruptionError(reason, diagnostics)` with `offset`, `corruptedOffset`, `reason`, `details`, `diagnostics`, `droppedFragments`, and `recoveredRecords`.

## `src/storage/sstable.mjs`

Constants: `SSTABLE_MAGIC = 0xAE615DB1557AB1E0n`, `FOOTER_SIZE = 48`, `BLOCK_TRAILER_SIZE = 5`, `DEFAULT_BLOCK_SIZE = 4096`, `DEFAULT_RESTART_INTERVAL = 16`, `COMPRESSION_NONE = 0`, `COMPRESSION_DEFLATE = 1`, `PUT = TYPE_PUT = 1`, and `DELETE = TYPE_DELETE = 0`.

| Export | Signature and return |
|---|---|
| Key helpers | `compareKeys(a,b)`, `compareInternalKeys(a,b)`, `compareInternalUserKey(internalKey,userKey)` → negative/zero/positive number. |
| Key codecs | `encodeInternalKey(userKey,seq,type = PUT)` / `makeInternalKey` → `Buffer`; `decodeInternalKey(key)` / `parseInternalKey` → `{ key, userKey, seq, type }`; `readInternalKeyTag(key)` → `{ seq,type }`; `internalKeyUserKey(key)` → `Buffer`. |

`BlockCache`: `new BlockCache(capacityBytes)`. Getters `capacity`, `capacityBytes`, `byteSize`, `size`, `hits`, `misses`, `evictions`, `lookups`, `hitRate`, and `stats` expose numeric counters or a stats object. `get(key)`/`peek(key)` → cached value or `undefined`; `has(key)` → `boolean`; `set(key,value,size = value.byteLength)` → this; `delete(key)` → `boolean`; `clear()` → this; `getStats()` → stats; `resetStats()` → this.

`SSTableBuilder`: `new SSTableBuilder(filePath, { blockSize = 4096, restartInterval = 16, compression = 'deflate', bloomFalsePositiveRate = 0.01, level = 0, createdAt = new Date(), internalKeys = false } = {})`; compression also accepts boolean, `'none'`, `0`, or `1`. `add(key,value)` → this and requires strictly increasing keys; `finish()` → `Promise<metadata>`. Getters `path`/`filePath` → `string`, `entryCount`/`estimatedSize` → `number`, `finished` → `boolean`.

`SSTableReader` is also the default export. Static `open(filePath,{ blockCache = null } = {})` → `Promise<SSTableReader>`. `getEntry(key,{ snapshotSeq } | snapshotSeq = {})` → `Promise<{key,value,userKey?,seq?,type?} | null>`; `get(...)` → `Promise<Buffer | null>`; `newIterator({ startKey,endKey,inclusiveStart,inclusiveEnd } = {})` → async iterator of `[Buffer,Buffer]` with `next()`/`return()`; `range(startKey,endKey,options)` → `AsyncGenerator<[Buffer,Buffer]>`; `[Symbol.asyncIterator]()` iterates all entries; `verifyChecksum()` → `Promise<true>`; `close()` → `Promise<void>`. A failed close retains the file handle for retry. Getters: `path`/`filePath`, defensive `metadata`, `minKey`/`maxKey`, `entryCount`, `bloomFilter`, `closed`, `dataBlockHandles`, and `stats` (`diskReads`, `blockReads`, `bloomSkips`, `pointLookups`).

`SSTableChecksumError(blockType,offset,expected,actual)` exposes those four fields. `SSTableFormatError(message,{ cause }?)` exposes `offset`, `blockType`, and standard `cause` when supplied. Both extend `Error`.

## `src/storage/memtable.mjs`

`MemTable` is also the default export. Options: `{ id = 0, walPath = null, writeBufferSize = 4 MiB, maxSize, maxBytes, random = Math.random, onUnreferenced = null }`; size aliases take the first defined value.

- Getters `size`, `refs`/`refCount`, `writeBufferSize` → `number`; `immutable` → `boolean`.
- `put(seq,key,value)`, `delete(seq,key)`, `ref()`, `markImmutable()` → this; `unref()` → remaining reference count.
- `get(key,snapshotSeq = MAX_SAFE_INTEGER)` → `{ found:false }` or `{ found:true,type:'put'|'delete',value,seq }`.
- `approximateMemoryUsage()` → `number`; `shouldFlush()` → `boolean`.
- `entries()` and `range(startKey,endKey,{ inclusiveStart = true,inclusiveEnd = false } = {})` → `Generator<{key,value,seq,type}>`; `[Symbol.iterator]()` is `entries()`.
- `_internalEntries(startKey,endKey,options)` is a generator of read-only internal-key/value views used by the storage engine; callers must not mutate them.

`MemTableManager` accepts the same size/random/id/walPath options. Getters `memTable`/`activeMemTable` → active table, `immutables`/`immutableMemTables` → copied table array, `nextId` → `number`. `put()`/`delete()` → manager; `get()` has `MemTable.get` semantics; `makeImmutable({ id,walPath } | walPath)` / `rotate()` / `rotateMemTable()` → queued old table; `addImmutable(table)` → table; `nextImmutable()` → table or `null`; `removeImmutable(tableOrId)` → `boolean`; `approximateMemoryUsage()` → `number`; `shouldFlush()` → `boolean`.

## `src/storage/manifest.mjs`

`manifestFileName(fileNumber)` → `MANIFEST-NNNNNN`; `writeCurrentAtomic(directory,fileName)` → `Promise<void>`.

`VersionEdit` is also the default export. `new VersionEdit({ addFiles = [], deleteFiles = [], lastSequence, nextFileNumber, logNumber, prevLogNumber, compactPointers = [] } = {})`; compact pointers may be an array or level-keyed object. File fields are `level,fileNumber,fileSize,minKey,maxKey,minSeq,maxSeq,entryCount,tombstoneCount`. `addFile(file)`, `deleteFile(level,fileNumber)`, and `setCompactPointer(level,key)` → this; `toJSON()` → JSON-safe edit with base64 keys; `serialize()`/`encode()` → `Buffer`; static `deserialize(stringOrBytes)` / `decode()` → `VersionEdit`.

`ManifestLog`: `new ManifestLog(directory,{ syncOnWrite = true } = {})`: `path` → current manifest path or `null`; `open()` → `Promise<this>`; `read({ truncate = false,strict = false } = {})` → `Promise<VersionEdit[]>` decorated with `records` and `diagnostics`; `recover()` → the same with truncation enabled; `append(edit)` → `Promise<VersionEdit>`; `writeSnapshot(edit)`/`compact(edit)` → `Promise<string>` new path; `close()` → `Promise<void>`.

## `src/storage/versionset.mjs`

`sstableFileName(fileNumber)` → zero-padded `NNNNNN.sst`.

`new Version(state,directory,onZeroRefs = null)`. Public state getters include `levels`/`files`, `lastSequence`, `nextFileNumber`, `logNumber`, `prevLogNumber`, `refCount`/`refs`. `reader(file,blockCache = null)` → `Promise<SSTableReader>`; `ref()` → this; `unref()` → remaining count; `getFiles(level)` → readonly files; `getCompactPointer(level)` → `Buffer | null`; `getOverlappingFiles(level,minKey,maxKey)` → files; `levelSize(level)`, `totalFiles()` → `number`; `filePath(file)` → `string`; `getEntry(key,{ snapshotSeq } | number)` → `Promise<entry | null>`; `get()` → `Promise<Buffer | null>`; `range(startKey,endKey,{ snapshotSeq,inclusiveStart,inclusiveEnd } = {})` → `AsyncGenerator<Entry>`.

`VersionSet` is also the default export. Static `open(directory,{ syncOnWrite,manifestLog } = {})` and `recover(directory,options)` → `Promise<VersionSet>`; constructor accepts the same options. Getters `current`/`currentVersion`, `lastSequence`, `nextFileNumber`, `logNumber`, and `prevLogNumber` mirror current-version state. `acquire()`/`ref()` → referenced `Version`; `release(version)` → `void`; `logAndApply(edit)` → `Promise<Version>`; `recover()` → `Promise<this>`; `compactManifest()` → `Promise<string>`; overlap/size/file-count methods mirror `Version`; `getEntry()`/`get()`/`range()` mirror current-version reads; `deleteObsoleteFiles()` → `Promise<string[]>`; `close()` → `Promise<void>`.

## `src/storage/flush.mjs`

`FlushManager` is also the default export. Construct with `new FlushManager(options)` or `new FlushManager(memTableManager,versionSet,options)`. Options: required `versionSet`; `memTableManager`/`memTables`, `directory`, `walDirectory`, `blockSize = 4096`, `restartInterval = 16`, `compression = 'deflate'`, `bloomFalsePositiveRate = 0.01`, `maxRetries = 2`, `retryDelayMs = 0`, and `cleanupWal = true`.

Getters `metrics`, `flushesCompleted`, `bytesFlushed`, `lastFlushDurationMs`, `failures` return copies/numbers; `flushing` → `boolean`. `flush(table = null,{ maxRetries,retries,retryDelayMs,logNumber } = {})` / `flushNext(options)` → `Promise<flushResult>`; `flushAll(options)` → `Promise<flushResult[]>`; `cleanupObsoleteWALs()` → `Promise<string[]>`. A flush result contains `fileNumber`, `filePath`, `metadata`, `table`, and `logNumber`.

## `src/storage/compaction.mjs`

`DEFAULT_COMPACTION_OPTIONS` is `{ numLevels:7,l0FileTrigger:4,l1MaxBytes:64 MiB,levelMultiplier:10,targetFileSizeBase:2 MiB,maxCompactionBytes:1600 MiB }`.

`CompactionEngine` (aliases `Compaction`, `LeveledCompaction`, default) accepts `(versionSet,options)` or `({ versionSet,flushManager,...options })`. Options are the defaults above plus `maxGrandparentOverlapBytes = min(MAX_SAFE_INTEGER,10*targetFileSizeBase)`, `logicalBytesFlushed = 0`, `oldestSnapshotSeq = null` (number or callback), `snapshotRegistry = null`, `blockCache = null`, `blockSize = 4096`, `restartInterval = 16`, `compression = 'deflate'`, `bloomFalsePositiveRate = 0.01`, `verifyChecksums = true`.

- Getters `numLevels`, `l0FileTrigger`, `l1MaxBytes`, `levelMultiplier`, `targetFileSizeBase`, `maxCompactionBytes` expose policy numbers; `logicalBytesFlushed`, `writeAmplification`, and a copied `metrics` object expose measurements.
- `recordFlush(bytes)` → this; `levelMaxBytes(level)`, `targetFileSize(level)` → `number`; `compactionScores(version?)` / `getCompactionScores(version)` → `number[]`.
- `pickCompaction(version?)` → job or `null`; `runCompaction(job,{ oldestSnapshotSeq } = {})` → `Promise<result>`; `compact({ full = false,oldestSnapshotSeq,maxCompactions } = {})` → `Promise<result[]>`; `compactAll(options)` is full compaction; `idle()` → `Promise<void>`.
- `MergeIterator(iterators,{ closeOnError = true } = {})` merges internal-key iterators/readers/MemTables. `next()` → `Promise<IteratorResult<[Buffer,Buffer]>>`; `return()` closes sources and returns a done result; `[Symbol.asyncIterator]()` returns itself.

## `src/storage/mvcc.mjs`

Constants are `SNAPSHOT_ISOLATION`, `SERIALIZABLE`, `OCC`, and `PESSIMISTIC`, with string values equal to their names. Isolation aliases `SI`/`SNAPSHOT` and mode aliases `OPTIMISTIC`, `OPTIMISTIC_CONCURRENCY_CONTROL`, `2PL`, `PESSIMISTIC_2PL`, and `PESSIMISTIC_CONCURRENCY_CONTROL` are accepted case-insensitively.

### Snapshots and batches

`Snapshot(registry,sequence)` getters `sequence`, `seq`/`timestamp`, `refs`/`refCount`, `released`; `ref()` → this; `unref()`/`release()` → remaining count.

`SnapshotRegistry({ initialSequence = 0,sequence } = {})`: getters `currentSequence`/`current`/`sequence`/`lastSequence`, `activeSnapshots`/`size`; `nextSequence()`/`allocate()`/`nextTimestamp()`/`timestamp()` → next number; `createSnapshot(sequence = current)`/`acquire()` → `Snapshot`; `releaseSnapshot(snapshot)`/`release()` → remaining count; `oldestActiveSnapshot()` → `number`.

`WriteBatch(operations = [])`: `length`/`size`; `put()`/`delete()`/`savepoint(name)`/`rollbackTo(name)`/`rollback(name)`/`clear()` → this; `latest(key)` → copied operation or `null`; `get(key)` → `Buffer | null`; `operations` and `entries()` → copied operations; `finalOperations()` → final operation per key in byte order.

### Locks and transactions

`WaitForGraph({ chooseVictim } = {})`: `size` → edge count; `edges` → copied adjacency `Map`; `addWait(waiter,holder)`/`addEdge()` → cycle array or `null`; `removeWait()`/`removeEdge()` → `boolean`; `removeTransaction(id)` → `void`; `detectCycle(start)` → cycle or `null`.

`LockManager({ timeout = 1000,lockTimeout,waitForGraph,onDeadlock,onTimeout } = {})`: `acquire(key,id,{ timeout } | timeout)` / `lock()` → `Promise<true>`; `release(key,id)` → `boolean`, or `release(id,reason?)` releases all; `releaseAll(id,reason?)` → `void`; `owner(key)` → id or `null`; `isLocked(key)` → `boolean`; `waitingCount(key)` → `number`.

`TransactionManager` is also the default export. `TransactionManager(store = null,{ isolation = SNAPSHOT_ISOLATION,mode = OCC,concurrency,lockTimeout = 1000,snapshots,store } = {})` also accepts an options-only first argument. `metrics`/`getStats()`/`stats()` → copied counters plus active count; `activeTransactions` → `number`; `beginTransaction({ isolation,mode,concurrency } = {})`/`begin()` → `Transaction`; snapshot methods mirror the registry; direct `get(key,{ snapshotSeq,snapshot } | number)` → `Promise<Buffer | null>`; `has()` → `Promise<boolean>`; `put()`/`delete()`/`writeBatch(operations)` → `Promise<number>`; `scan()`/`range()` with bounds, `inclusiveStart`, `inclusiveEnd`, `limit`, `reverse`, `snapshotSeq` → `Promise<Entry[]>`; `close()` rejects new work, drains already queued commits, and aborts remaining active transactions → `Promise<void>`.

`Transaction(manager,id,options)` is normally created by the manager. Getters `readSet`, `writeSet`, `active`; public state includes `id`, `snapshot`, `snapshotSeq`, `isolation`, `mode`, `state`, `commitSeq`. `get(key)`/`getForUpdate(key)` → `Promise<Buffer | null>`; `put()`/`delete()` → `Promise<this>`; `savepoint()`/`rollbackTo()`/`rollbackToSavepoint()` → this; `scan()`/`range()` → `Promise<Entry[]>` with the scan options above; `prepare()` → `Promise<this>`; `commit()` → `Promise<number>` (snapshot sequence for read-only); `rollback()`/`abort()` → `Promise<void>`.

Errors: `MVCCError(message,{cause}?)`; `TransactionStateError(id,state,operation)` with those fields; `WriteConflictError(id,key,{snapshotSeq,conflictSeq,reason}?)` with transaction/key/conflict fields; `DeadlockError(cycle,victim?)` with `cycle`, `path`, `victim`, `transactionId`; `LockTimeoutError(key,id,timeout)` with `key`, `transactionId`, `timeout`.

## `src/storage/lsm-store.mjs`

`walFileName(number)` → zero-padded `NNNNNN.wal`. `LSMStore` is also the default export.

`LSMStore.open(directory,options)` → `Promise<LSMStore>`; the constructor takes the same arguments but opening performs locking and recovery. Options:

- `syncOnWrite = false`, `groupCommit = true`, `groupCommitMaxBatch = 256`, `writeBufferSize = 4 MiB` (`maxMemTableSize` alias), `maxWalSize = 64 MiB` (`maxWalFileSize`), `blockCacheSize = 8 MiB` (`cacheSize`), `closeFlush = true` (`flushOnClose`).
- `backgroundFlushIntervalMs = 100` (`flushIntervalMs`), `backgroundCompactionIntervalMs = 200` (`compactionIntervalMs`); zero disables a timer. `backgroundFlush = false`/`autoFlush = false` and `backgroundCompaction = false`/`autoCompaction = false` select zero when no interval is supplied.
- Forwarded options: `random`, `isolation`, `mode`/`concurrency`, `lockTimeout`, `blockSize`, `restartInterval`, `compression`, `bloomFalsePositiveRate`, `flushRetries`, `flushRetryDelayMs`, `numLevels`, `l0FileTrigger`, `l1MaxBytes`, `levelMultiplier`, `targetFileSizeBase`, `maxCompactionBytes`, `maxGrandparentOverlapBytes`, `verifyChecksums`.

Methods: static `open(directory,options)` → `Promise<LSMStore>`; `getEntry(key,{ snapshotSeq,snapshot } | number)` → `Promise<{key,value,seq,type} | null>`; `get()` → `Promise<Buffer | null>`; `has()` → `Promise<boolean>`; `put(key,value,{ seq,sequence,transactionId } = {})`, `delete(key,options)`, `writeBatch(operations,options)` → `Promise<number>`; `flush()` → `Promise<flushResult[]>`; `compact({ full,oldestSnapshotSeq,maxCompactions } = {})` → `Promise<compactionResult[]>`; `scan()`/`range()` → `AsyncGenerator<Entry>` with `snapshotSeq`/`snapshot`, bounds, `inclusiveStart`, `inclusiveEnd`, `limit`, `reverse`, and mutually exclusive `prefix`; `beginTransaction()`/`begin()` → `Transaction`; `createSnapshot()` → `Snapshot`; `releaseSnapshot(snapshot)` → remaining count; `checkpoint(emptyDestination)` → `Promise<{directory,sequence,logNumber,nextFileNumber,files}>`; `stats()` → the JSON-safe store snapshot; `close()` → `Promise<void>`. Getters `closed` → `boolean`, `lastSequence`/`currentSequence` → `number`. Failed checkpoints remove copied and temporary files so the same empty destination can be retried. Close rejects new work, drains direct writes and transaction commits already queued, then closes the WAL and remaining resources; recovery skips WAL operations whose sequences are already represented by SSTables.

Errors: `LSMStoreError(message,{cause}?)`; `StoreClosedError()`; `DirectoryLockError(directory,pid = null)` with `directory` and `pid`. `DirectoryLockError` is also used for a nonempty checkpoint destination.

## `src/storage/index.mjs`

Re-exports every named export from all storage modules above. The default is `LSMStore`; there are no additional methods or options.

## `src/tsdb/compression.mjs`

`GORILLA_CHUNK_MAGIC` is the bytes for `AGR1`; `GORILLA_CHUNK_HEADER_BYTES = 64`. A timestamp is a safe-integer `number` or signed-64-bit `bigint`.

- `BitWriter(initialCapacity = 256)`: getters `bitLength`/`byteLength`; `writeBit(0|1|boolean)`, `writeBits(nonnegativeSafeInteger,count)`, `writeBigIntBits(bigint,count)` → this; `toBuffer()` → `Uint8Array`.
- `BitReader(bytes,bitLength = bytes.length*8)`: getters `position`, `bitLength`, `remainingBits`, `eof`; `readBit()` → 0/1; `readBits(count ≤ 53)` → `number`; `readBigIntBits(count)` → `bigint`; `skipBits(count)` → this.
- `TimestampCodec(values = [])`: getters `count`, `bitLength`; `append(timestamp)`/`encode()`/`appendAll(iterable)` → this; `toBuffer()`/`finish()` → `Uint8Array`; static `encode(values)` → bytes; static `decode(bytes)` → `Array<number | bigint>`.
- `FloatCodec(values = [])`: the same instance surface as `TimestampCodec`, with numeric values; static `encode(values)` → bytes and `decode(bytes)` → `number[]`.
- `GorillaChunkEncoder`: `append(timestamp,value)` also accepts `[timestamp,value]` or a sample object; `appendAll(samples)` → this; `snapshot()`/`freeze()`/`toBuffer()` → independent `Uint8Array`; static `encode(samples)` → bytes. Getters: `count`/`sampleCount`/`size`, `minTs`/`minTimestamp`, `maxTs`/`maxTimestamp`, `rawByteSize`/`rawSize`, `compressedByteSize`/`compressedSize`, `compressionRatio`/`ratio`.
- `GorillaChunkDecoder(bytes)`: the same getters plus `serializedByteSize` and `checksum`; `toBuffer()` → copied bytes; `decode()` → copied samples; `decode(index)`/`get(index)` → one sample; `at(index)` → sample or `undefined`; `decodePairs()` → `[timestamp,value][]`; `decodeRange(minTs,maxTs,{ inclusiveStart = true,inclusiveEnd = true } = {})` / `range()` → samples; `[Symbol.iterator]()` iterates samples; static `decode(bytes)` → samples.
- `Varint`: static `encode(numberOrBigint)` → bytes; `read(bytes,offset = 0)` → `{ value:number|bigint,offset,bytesRead }`; `decode(bytes)`/`decodeSigned(bytes)` → number or bigint; `decodeBigInt(bytes)` → bigint; `encodeSigned(value)` → bytes. Function aliases are `varintEncode`/`encodeVarint` and `varintDecode`/`decodeVarint`.
- `Simple8b.encode(values)` / `simple8bEncode(values)` → bytes; `Simple8b.decode(bytes)` / `simple8bDecode(bytes)` → `Array<number | bigint>`.

Malformed/truncated encodings, invalid windows, counts, and checksums throw `TypeError` or `RangeError`.

## `src/tsdb/index.mjs`

`ARRAY_CONTAINER_LIMIT = 4096`; `DEFAULT_MAX_REGEX_LENGTH = 256`.

Label helpers: `normalizeLabelSet(labels)` / `normalizeLabels` → a name-sorted plain object from an object, `Map`, or pair iterable; `canonicalSeriesKey(labels)` / `canonicalizeLabelSet` / `encodeSeriesKey` → canonical string; `fnv1a(string)` → eight-digit hexadecimal string; `fingerprintLabels(labels)` / `seriesFingerprint` → FNV-1a of the canonical key.

`PostingList(ids = [])` stores unique uint32 IDs. Getters `size`, `containerType`/`container` (`array` or `bitmap`), `isBitmap`; `add(id)`/`compact()` → this; `has(id)` → `boolean`; `remove(id)`/`delete(id)` → `boolean`; `toArray()` → copied sorted IDs; `[Symbol.iterator]()` → ID iterator; instance/static `intersect`, `union`, `difference` → new `PostingList`; static `unionAll(lists)` → new list; `serialize()`/`toBuffer()` → bytes; static `deserialize(bytes)`/`fromBuffer(bytes)` → list.

`InvertedIndex({ maxRegexLength = 256,regexCacheSize = 256 } = {})`: static `postingKey(name,value)` → JSON string; `getOrCreateSeries(labels)` → numeric ID; `getSeriesLabels(id)` → copied labels or `undefined`; `deleteSeries(idOrIterable)` → deleted count; `compactPostings()` → this; `findSeries(matchers = [])` → sorted IDs; `labelNames()` → sorted names; `labelValues(name,matchers = [])` → sorted values; `stats()` → `{ seriesCount,labelNameCount,labelValueCount,postingListCount,postingEntryCount,deletedSeriesCount,regexCacheSize }`.

Regexes are Unicode, fully anchored, cached, and reject backreferences and unsafe repeated groups with `RangeError`.

## `src/tsdb/block.mjs`

`PersistentBlock` (alias `Block`) is normally obtained through `create` or `open`; its constructor is `(directory,metadata,series,index,idToKey)`.

- Static `create(parentDirectory,series,{ id = randomUUIDWithoutDashes,compactionLevel = 0,resolutionMs = 0,createdAt = Date.now(),parents = [] } = {})` → `Promise<PersistentBlock>`; `open(directory)`/`load(directory)` → `Promise<PersistentBlock>`.
- Getters: `id`, `minTime`, `maxTime`, `numSeries`, `numSamples`, `compactionLevel`, `resolutionMs`, `createdAt`, copied `parents`, and `index`.
- `allSeries()` → deep-copied `Series[]`; `queryRange(matchers,startTs,endTs)` and `queryInstant(matchers,ts,lookbackMs)` → copied `Series[]`; `toJSON()` → metadata with copied parents. Sample timestamps must be safe integers and values must be finite numbers.

## `src/tsdb/tsdb.mjs`

`TSDBWAL(path,{ syncOnWrite = true } = {})`: `open()` → `Promise<this>`; `append(record)`/`appendBatch(records)`/`sync()`/`reset()`/`close()` → `Promise<void>`. Public recovery fields are `records`, `recoveredRecords`, and `discardedBytes`. Failed reset/close operations retain an open handle for retry; reset errors expose `tsdbWalTruncated` when truncation already completed.

`HeadBlock({ outOfOrderWindowMs = 7200000,blockDurationMs = 7200000,maxSamples = 100000,wal = null } = {})`: getters `numSeries`, `numSamples`, `span`, `shouldFlush`; `append(labels,timestamp,value)` → `Promise<HeadSample>`; `appendBatch(samples)` → `Promise<HeadSample[]>`; `queryRange()`/`queryInstant()` → `Series[]`; `seriesData()` → sorted copied series; `clear()` → `void`.

`TSDB.open(directory,options)` and module function `open(directory,options)` → `Promise<TSDB>`; `TSDB` is also the default export. Options: `blockDurationMs = 7200000`, `outOfOrderWindowMs = blockDurationMs`, `maxHeadSamples = 100000` (`maxSamples`/`sampleLimit`), `retentionMs = Infinity`, `lookbackMs = 300000`, `syncOnWrite = true`, and `retentionTiers = []`. Each tier is `{ resolutionMs = 0,retentionMs }`.

Blocks are merged in logical `createdAt` order so the newest write wins at duplicate series/timestamps. A compacted block inherits the maximum parent `createdAt`; newly flushed and downsampled blocks receive a later creation timestamp. A flush whose WAL was already truncated publishes its durable block and clears the head even if reopening the WAL fails. Compaction and retention attempt every parent/block removal before reporting the first failure; successful replacements remain active, failed parents stay retryable, and reopen discards parents superseded by durable replacements.

| Method | Signature and return |
|---|---|
| Ingest | `ingest(metric,labels,ts,value)` → `Promise<HeadSample>`; `ingestBatch([{ metric,labels,timestamp|ts,value }])` → `Promise<number>`. |
| Flush | `flush()` → `Promise<PersistentBlock | null>`. |
| Range | `query(matchers,startTs,endTs,{ resolutionMs = 0,includeRollups = false } = {})` → `Series[]`. |
| Instant | `queryLatest(matchers,{ ts|timestamp = Date.now(),lookbackMs,resolutionMs,includeRollups } = {})` → `Series[]`, one newest sample per series. |
| Delete | `deleteSeries(matchers,startTs,endTs)` → `Promise<number>` matched series count; creates tombstones. |
| Maintenance | `compact()` → `Promise<PersistentBlock[]>`; `applyRetention(nowMs)` → `Promise<string[]>` removed IDs. |
| Downsample | `downsample(rule)` → `Promise<PersistentBlock | null>`. |
| Introspection | `stats()` → series/head/block/tombstone/WAL/retention/closed counters; `close()` → `Promise<void>`. |

Downsample rule options: `resolutionMs` or `intervalMs` (required positive), `sourceResolutionMs = 0`, `aggregations` or `functions = ['avg','min','max','sum','count']`, `startTs`/`start`, `endTs`/`end`, `alignOrigin = 0`, `matchers = []`, and `compactionLevel = 0`.

## `src/tsdb/analytics.mjs`

Samples may be `{ timestamp,value }` or `[timestamp,value]`; value-only aggregate functions also accept numbers. Inputs are stably timestamp-sorted where relevant.

| Export | Signature and return |
|---|---|
| Windows | `tumblingWindow(samples,windowMs,alignOrigin = 0)` and `slidingWindow(samples,windowMs,stepMs)` → `[start,end,samples[]][]`. |
| Rates | `rate(samples,rangeMs)`, `irate(samples)`, `increase(samples,rangeMs)`, `delta(samples,rangeMs)`, `deriv(samples)` → `number`. |
| Aggregates | `sum`, `avg`, `min`, `max`, `count`, `variance`, `stddev`, `sumOverTime`, `avgOverTime` → `(samples) → number`; `quantileOverTime(q,samples)` → `number`. |
| Histogram | `histogramQuantile(q,[{ le|upperBound,count }])` → `number`; `le` accepts `+Inf`. |
| Smoothing | `movingAverage(samples,windowSize = 3)` and `exponentialMovingAverage(samples,alpha = 0.2)` → samples. |
| Forecast | `holtWinters(samples,{ alpha = .2,beta = .1,gamma = .1,seasonLength = 12,forecastSteps = 1 } = {})` → forecast samples. |
| Anomalies | `zScoreAnomalies(samples,{ windowSize = 30,threshold = 3 } = {})` → samples plus `zScore`; `madAnomalies(...{ windowSize = 30,threshold = 3.5 })` → samples plus `madScore`; `ewmaControlChart(samples,{ alpha = .2,sigma = 3 } = {})` → samples plus `ewma`, `ucl`, `lcl`, `anomaly`. |

`StreamingQuantileEstimator({ compression = 100 } = {})` also accepts a numeric compression argument. Public fields include `compression`, `count`, `min`, `max`; `size` → centroid count; `add(value)`/`observe(value)`/`addAll(values)` → this; `quantile(q)`/`getQuantile(q)` → `number`; `reset()` → `void`. Empty means/quantiles return `NaN` where applicable.

## `src/query/sql-parser.mjs`

`tokenize(source)` / `lex(source)` → token array; `parse(source)` (also default) → statement AST; `parseExpression(source)` → expression AST; `astToSql(node)` → normalized SQL string. Parsing and formatting enforce bounded expression nesting and reject cyclic ASTs with `SqlSyntaxError`; integer literals outside the safe-double range retain bigint values.

`SqlLexer` (alias `Lexer`) exposes `position()` → offset, `peek(distance = 0)` → character, `advance()` → consumed character, `error(message,position?)` → throws `SqlSyntaxError`, `token(type,value,start,rawStart,extra)` → token, `skipSpaceAndComments()` → `void`, `scanNumber(start,rawStart)`/`scanQuoted(quote,start,rawStart)` → token, and `tokenize()` → tokens.

`SqlParser(source)` exposes token primitives `current()`, `lookahead(distance = 1)`, `advance()` → token; `at(value)`, `atKeyword(keyword)`, `match(value)`, `matchKeyword(keyword)` → token/boolean as appropriate; `expect(value)`, `expectKeyword(keyword)` → token; `fail(message)` → never/throws. AST builders are `parseIdentifier()` → identifier, `parseQualifiedName()` → qualified name, `parse()` → statement, `parseExpressionEntry()` → expression, `parseStatement()` → statement, `parseExplain()`, `parseCreateTable()`, `parseColumnDefinition()`, `parseDataType()`, `parseDropTable()`, `parseInsert()`, `parseUpdate()`, `parseDelete()` → corresponding AST nodes, `parseQuery()`/`parseSelectCore()` → SELECT AST, `parseTableFactor()` → table factor, `parseOrderTerms()` → order terms, `parseExpression()` and precedence stages `parseOr`, `parseAnd`, `parseNot`, `parseComparison`, `parseAdditive`, `parseMultiplicative`, `parseUnary`, `parsePrimary`, `parseColumnOrFunction`, `parseWindowSpecification`, `parseFrameBound`, `parseCase` → their respective expression/specification nodes.

`SqlSyntaxError(message,source,position)` extends `SyntaxError` and exposes `reason`, `line`, `col`/`column`, `offset`, `position`, and `snippet`.

## `src/query/promql-parser.mjs`

`parseDuration(text)` → milliseconds, supporting ordered `y,w,d,h,m,s,ms` units; `formatDuration(milliseconds)` → PromQL duration; `tokenizePromQL(source)` / `lexPromQL` → tokens; `parsePromQL(source)` → expression AST; `formatPromQL(ast)` → normalized expression string. Parsing and formatting enforce bounded expression nesting and reject cyclic ASTs. Syntax failures use `PromQLSyntaxError(message,source = '',position = {line:1,col:1,offset:0})`, exposing `reason`, `line`, `col`, `offset`, `position`, and `snippet`.

## `src/query/optimizer.mjs`

### Statistics, catalog, and plan nodes

`EquiDepthHistogram(values,bucketCount = 16)` also accepts `{ values,bucketCount,buckets,totalCount,rowCount,nullCount,distinctCount,valueFrequencies }`. Static `fromValues()` and `fromBuckets(buckets,options)` → histogram. `estimateNDV()`/`estimateDistinct()` → number; `equals`, `lessThan`, `lessThanOrEqual`, `greaterThan`, `greaterThanOrEqual`, `between(lower,upper)`, `in(values)` → estimated frequencies; `selectivity(operator,value,upper)` / `estimateSelectivity()` / `getSelectivity()` → fraction.

`Catalog(tables = [])` (alias `SchemaRegistry`) accepts table arrays, table maps, or `{ tables }`. Table definitions support `columns`, `primaryKey`/`primaryKeys`, `indexes`, and `rowCount`/`rows`/`cardinality`; columns support type/nullability, `histogram`, `values`, `bucketCount`, `nullFraction`, `distinctCount`/`ndv`, and `stats`. `addTable(name,definition)`/`registerTable()` → normalized table; `getTable()`/`getColumn()` → object or `undefined`; `requireTable()` → table or throws; `hasTable()` → boolean; `addIndex(table,index)`/`registerIndex()` → normalized index; `setColumnStatistics(table,column,statistics)` → updated column.

`PlanNode` initializes `type`, `schema`, `estimatedRows`, `selectivity`, `cost`, `ioCost`, `cpuCost`, and `physicalOperator`. Constructors, all returning their node type:

- `Scan(table,{ alias,columns = [],schema,predicate = null,rowCount = null } = {})`.
- `Filter(input,predicate)`; `Project(input,expressions = [],{ distinct = false,alias = null,schema } = {})`.
- `Join(left,right,joinType = 'inner',condition = null)`; third argument may be `{ joinType,condition }`.
- `Aggregate(input,groupBy = [],aggregates = [])`; second argument may be `{ groupBy,aggregates,schema }`.
- `Sort(input,orderBy = [])`; `Limit(input,limit,offset = null)`; `TopN(input,orderBy,limit,offset = null)`.
- `Union(inputs,rightOrAll = true,allOrOperator = true,operator = 'UNION')`, supporting two-input and array-input forms and `UNION`, `INTERSECT`, `EXCEPT`.
- `Window(input,functions = [])`; `CteRef(name,definition = null,{ columns = [],recursive = false,schema } = {})`; `Values(rows,columns = [],{ schema,alias = null } = {})`.

Functions: `planChildren(plan)` → child nodes; `collectColumnRefs(expression)` → column references; `splitConjuncts(predicate)` → expression array; `combinePredicates(predicates)` → expression or `null`; `foldExpression(expression)` → folded expression.

### Planning and optimization

`LogicalPlanner(catalog = null)` also accepts `{ catalog }`. `plan(astOrSql)` → `PlanNode`; public planning stages `planSelect(ast,outerScopes)`, `planCtes(withClause,outerScopes)`, `planTableFactor(factor,outerScopes)` → plan or `void` for CTE registration; `expandStars(items,scope)` → select items; `validateExpression(expression,scopes)` → `void`. `planQuery(ast,catalog = null)` → plan.

`RuleBasedOptimizer({ maxIterations = 32 } = {})` (alias `RBO`): `optimize(plan)`/`optimizeFixedPoint(plan)` → plan; `formatTrace()` → strings; `applyRule(plan,iteration,rule,transform)` → transformed plan; `rewriteTree(plan,iteration)` → rewritten plan. Public `trace`/`ruleTrace` records and `iterations` describe the latest run.

`CardinalityEstimator(catalog = null)`: `estimate(plan)`/`estimatePlan(plan)` → plan with estimates; `estimatePredicate(predicate,scope)`/`estimateComparison(predicate,scope)` → selectivity. Convenience functions `estimateCardinality(plan,catalog = null)` → plan and `estimatePredicateSelectivity(predicate,scope,catalog = null)` → number.

`CostBasedOptimizer(catalog = null,{ ioWeight = 1,cpuWeight = 1,optimizeJoinOrder = true } = {})` (alias `CBO`) exposes the physical-planning API: `optimize(plan)` → optimized plan; `physical(plan)`, `physicalScan(scan)`, `physicalFilter(filter,input)`, `flattenJoins(plan)`, `optimizeJoinOrder(plan)`, `subsetDP(leaves,conditions)`, `greedyJoinOrder(leaves,conditions)` → plans or plan components; `setCost(node,rows,selectivity,io,cpu)` → node; `findIndex(input,reference)` → matching index or `null`; `equiPairs(left,right,condition)` → equijoin pairs; `choosePhysicalJoin(left,right,condition,joinType = 'inner')`/`selectJoinAlgorithm(left,right,condition)` → physical join; `applicableConditions(mask,leftMask,rightMask,leaves,conditions)` → applicable conditions.

`QueryOptimizer(catalog = null,options = {})` (default export) combines all stages: `plan(astOrSql)` → logical plan; `optimize(astOrPlan)` → optimized plan; `ruleTrace()` → RBO trace records. `optimizePlan(plan,catalog = null,options = {})` and `optimizeQuery(ast,catalog = null,options = {})` → optimized plan; `explainPlan(plan)` → indented plan-tree string. Options are forwarded to RBO/CBO.

`CatalogError(message)` and `QueryPlannerError(message)` extend `Error`.

## `src/query/executor.mjs`

`BATCH_SIZE = 1024`. `QueryExecutionError(message,{ cause }?)` extends `Error`.

`ColumnBatch(columns = {},{ length,selection = null,nullMasks } = {})` accepts a column map or row array. Getters `size`/`rowCount`; `getColumn(name)` → array-like storage; `sourceIndex(row)` → source index; `getValue(row,name)` → value or `null`; `isNull(row,name)` → boolean; `select(indexes,count = indexes.length)` → column-sharing batch with owned selection; `toRows()` → row objects; static `fromRows(rows,columns?,options)` → batch.

All vector operators implement `open()` → `Promise<void>`, `next()` → `Promise<ColumnBatch | null>`, `close()` → `Promise<void>`, and `collect()` → `Promise<{ columns,rows }>`; base `VectorOperator` provides these methods and inherited implementations are not repeated below.

- `RelationOperator(relation,{ batchSize = 1024 } = {})` iterates an in-memory relation.
- `TableScanOperator(store,table,{ alias,predicate = null,batchSize = 1024,startKey,endKey,lowerBound,upperBound } = {})` scans SQL rows and can override `collect()`.
- `FilterOperator(input,predicate)` filters a batch/stream predicate.
- `ProjectOperator(input,expressions,{ distinct = false } = {})`.
- `HashJoinOperator(left,right,{ joinType = 'inner',condition,leftKey,rightKey } = {})`; key callbacks default to empty keys and condition defaults to true.
- `SortOperator(input,orderBy)`; `TopNOperator(input,orderBy,limit,offset = 0)`; `LimitOperator(input,limit,offset = 0)`.
- `SetOpOperator(left,right,{ operator = 'UNION',all = false } = {})`.
- `HashAggregateOperator(input,{ groupBy = [],aggregates = [] } = {})`.
- `WindowOperator(input,functions,evaluate)`; `evaluate` is the expression callback.

`evaluateExpression(expression,row = {},columns = [],parameters = [])` → expression value or a `Promise` when evaluation requires asynchronous subqueries.

`QueryExecutor` (aliases `SqlExecutor`, `Executor`, default) is `new QueryExecutor(store,{ batchSize = 1024,parameters = [] } = {})`; `batchSize` must be a positive safe integer. `execute(sqlOrAst,parameters = this.parameters)` / `query()` / `executeSql()` → `Promise<result>`; result is `{ type,command,columns,rows,values,rowCount,affectedRows }`, with EXPLAIN additionally exposing `plan` and optional execution fields. A per-store queue serializes complete validate-and-write operations for DDL, row mutations, and index changes across executor instances, and a failed mutation does not block subsequent work. Unnumbered parameters use per-execution state across concurrent calls. Bigint literals retain exact arithmetic and aggregation; mixed bigint/fractional operations and lossy integer casts throw `QueryExecutionError`. `ROUND` accepts safe-integer decimal places and preserves finite results at extreme scales. JSON/structural values used in stored rows or result keys reject cycles, excessive depth, sparse arrays, non-plain objects, bigint/non-finite numbers, and invalid dates with structured errors. `listTables()` → `Promise<schema[]>`; `createIndex(table,columns,{ name,unique = false } = {})` → `Promise<result>`; `dropIndex(table,index)` → `Promise<result>`.

## `src/query/hybrid-query.mjs`

`HybridQuery` is also the default export; `createHybridQuery(engines)` constructs one. Engines are `{ bm25,vector,geo,graph }`, with aliases `bm25Index`/`textIndex`, `hnsw`/`vectorIndex`, `rtree`/`geoIndex`, and `graphStore`; positional `new HybridQuery(bm25,vector,options)` is also accepted. Defaults are `rrfK = 60`, `weights = { text:1,vector:1 }`, `candidateLimit = 100`, and `limit = 10`; `textWeight`/`bm25Weight`, `vectorWeight`, and an injectable `clock` are supported. An absent engine disables that query leg.

- `query(request)` / `execute(request)` → `{ results,explain,trace }`; `search(request)` → results only; `explain(request)` → trace only. `query(text,vector,options)` and vector-only shorthand are accepted. `recommend(start,request)` constrains results to graph-reachable items and also accepts a single request containing `graph.start`.
- Requests accept `text`/`textQuery`/`query`, `vector`/`vectorQuery`/`embedding`, `limit`/`k`, `candidateLimit`/`candidates`, `rrfK`/`rankConstant`, fusion weights, and `filterMode = 'pre'|'post'`. `predicate(metadata,id,result)` / `where` filters attributes. Limits are nonnegative safe integers or `Infinity`; fusion weights are finite and nonnegative with at least one positive value.
- `geo` supports `{ type:'radius',center,radius }`, `{ type:'bbox',bbox }`, and `{ type:'knn',center,k }`, including `mode`/`kind`, `point`, `box`, `radiusMeters`, and `limit` aliases plus a geo `predicate`. Pre-filtering restricts source candidates and is pushed into HNSW; post-filtering applies the globally computed geo set after fusion. Results include `geoDistance` for radius/kNN matches.
- `graph` accepts a start ID or `{ start,hops,direction,edgeLabels,includeStart }`, with `startVertex`/`source`/`vertex`, `maxHops`/`k`, and `labels` aliases. Direction is `out`, `in`, or `both`; recommendation results include minimum `hops`/`graphDistance`.
- Each result contains `id`, fused `score`/`rrfScore`, source scores/ranks and RRF `contributions`; available text, snippet, metadata, and vector distance are retained. Explain contains candidate counts, pruning ratios, per-stage `latencyMs`, `totalLatencyMs`, and `wallLatencyMs`; `trace` aliases the explain object.

`reciprocalRankFusion(textResults,vectorResults,{ rrfK,rankConstant,weights,textWeight,bm25Weight,vectorWeight,limit } = {})` (alias `rrf`) computes one-based RRF over score-sorted BM25 results and distance/similarity-sorted vector results. Numeric IDs sort before strings for deterministic ties. `compareDocumentIds(left,right)` exposes that comparator. `expandGraph(graph,start,{ hops,maxHops,k,direction,edgeLabels,labels,includeStart } = {})` (alias `graphExpansion`) performs deterministic BFS and returns `{ id,hops,distance }` at shortest distances; missing start vertices return an empty array.

## `src/query/promql-executor.mjs`

`PromQLExecutor` (alias `PromQLQueryExecutor`, default) is `new PromQLExecutor(tsdb,{ lookbackMs = tsdb.options.lookbackMs || 300000,defaultStepMs = 60000 } = {})`.

- `execute(expression,{ time,start,end,step,range } | time)` / `query()` selects instant or range execution.
- `executeInstant(expression,{ time|timestamp|ts = Date.now() } | time)` / `instant()` / `queryInstant()` → `Promise<{ resultType:'scalar'|'string',result:[seconds,string] } | { resultType:'vector',result:[{ metric,value:[seconds,string] }] }>`.
- `executeRange(expression,{ start|startTs,end|endTs,step|stepMs } | start,end,step)` / `range()` / `queryRange()` → `Promise<{ resultType:'matrix',result:[{ metric,values:[[seconds,string]] }] }>`.

`PromQLExecutionError(message)` extends `Error`; invalid expression types, times, steps, and function arities use this class. Aggregate means and interpolated quantiles remain finite across opposite finite extremes. Cyclic ASTs are rejected before execution. Range and subquery loops reject steps that cannot advance at the current timestamp and subquery ranges outside the safe timestamp domain.

## `src/raft/consistent-hash.mjs`

`UINT32_RANGE = 0x100000000`; `murmur3_32(value,seed = 0)` and `fnv1a32(value)` → uint32.

`ConsistentHashRing` (default) accepts `(nodes = [],{ replicas = 64,hash = 'murmur3',hashFunction } = {})`, `(nodes,replicaCount)`, or an options object with `nodes`. `hash` also accepts `fnv1a`/`fnv`.

- Getters `size`/`nodeCount` → number, `nodes` → copied IDs, `points` → copied virtual points.
- `hash(key)` → uint32; `addNode(id,replicas?)`/`add()` → this on insertion or `false` for duplicate; `removeNode(id)`/`remove()` → boolean; `hasNode(id)` → boolean; `clear()` → `void`.
- `getNode(key)`/`get()` → node ID or `null`; `getPreferenceList(key,replicationFactor = 1)`/`preferenceList()` → distinct node IDs; `distribution(keys)` → `Map<nodeId,count>`.
- `getBalanceStats(keys = [])` / `getStats()` / `balanceStats()` → count, mean/variance/deviation/CV, extrema, and per-node distributions; `getVirtualNodeStats()` → virtual-node count and replica statistics.

## `src/raft/raft.mjs`

Role constants `FOLLOWER`, `CANDIDATE`, `LEADER` are strings; `EntryType` is frozen `{ COMMAND:'COMMAND',NOOP:'NOOP',CONFIG:'CONFIG' }`.

`RaftNode` (default) requires `{ id }` and accepts `peers = []`, `send`, `persist`, `apply`, `persistedState`, `maxEntriesPerAppend = 100`, `maxInflightAppends = 8`, `maxSnapshotChunkSize = 65536`, `preVote = true`. Persisted state is `{ currentTerm,votedFor,log,snapshot }`; callbacks are synchronous message/persistence/apply hooks.

| Member group | Methods and return types |
|---|---|
| Getters | `state` → role; `lastLogIndex`, `lastLogTerm`, `quorumSize` → number; `persistedState` → defensive persisted state. |
| Log access | `logOffset(index)` → number; `getEntry(index)` → entry or `null`; `termAt(index)` → number; `entriesFrom(index,limit?)` → copied entries. |
| Roles/elections | `becomeFollower(term,leaderId?)`/`stepDown()` → boolean; `startPreVote()`, `startElection()` → boolean; `electionTimeout()`/`timeout()` → `void`. |
| Proposals | `propose(command)`/`proposeConfig(command)` → `{ ok:true,index,term }` or `{ ok:false,leaderId }`. |
| Vote RPCs | `handleRequestPreVote(request)`, `handleRequestPreVoteResponse(response)`, `handleRequestVote(request)`, `handleRequestVoteResponse(response)` → response message or `void`. |
| Append RPCs | `handleAppendEntries(request)` → response message; `handleAppendEntriesResponse(response,sender)` → `void`; `sendAppendEntries(peer,{ force = false,heartbeat = false,readIndexId } = {})` → outbound message or `null`; `heartbeat()`, `broadcastAppendEntries()`/`broadcastAppend()` → `void`; `advanceCommitIndex()` → `void`. |
| Snapshots | `compactLog(upToIndex,snapshotData)` → snapshot; `sendInstallSnapshot(peer,offset = 0)` → outbound message or `null`; `handleInstallSnapshot(request)` → response message; `handleInstallSnapshotResponse(response,sender)` → `void`. |
| ReadIndex | `readIndex()` → `{ ok:true,id }` or `{ ok:false,leaderId }`; `getReadIndexStatus(id)` → status or `null`; `isReadIndexReady(id)` → boolean; `takeReadIndex(id)` → ready context or `null`. |
| Dispatch | `receive(message)`/`handleMessage(message)` → the corresponding RPC response or `void`. |

Malformed node IDs, terms, entries, indices, chunks, and messages throw `TypeError` or `RangeError`.

## `src/raft/simulator.mjs`

`stableStringify(value)` → deterministic JSON-like string. `RaftSimulator` is the default and has aliases `Simulator` and `ClusterDriver`; `FaultInjectingNetwork` aliases `Network`; `KVStateMachine` aliases `DeterministicKV`.

### Deterministic helpers

- `Mulberry32(seed = 1)`: `state` getter/setter; `nextUint32()` → uint32; `next()`/`nextFloat()` → `[0,1)` number; `int(minInclusive,maxExclusive)` → integer; `range(min,max)` → number; `chance(probability)` → boolean; `pick(values)` → element; `clone()` → independent PRNG.
- `MinHeap(compare?)`: `size`/`length`; `push(value)` → heap; `peek()` → value or `undefined`; `pop()` → value or `undefined`; `clear()` → `void`; `toArray()` → heap-order copy.
- `EventQueue()` extends `MinHeap`: `nextTime` → number or `null`; `schedule(time,type,data = {})`/`enqueue()` → scheduled event.
- `FaultInjectingNetwork({ nodeIds = [],random,seed = 1,minLatencyMs = 1,maxLatencyMs = 5,dropRate = 0,duplicateRate = 0,reorderProbability = 0,schedule,trace } = {})`: `configure(options)` updates latency/fault options; `linkKey(from,to)` → string; `allows(from,to)` → boolean; `dropLink`, `partition(groupA,groupB)`, `isolate(id)`, `healAll()` → network; `send(message)` schedules delivery and returns `void`; `markDelivered()` increments delivery count; `getState()` → counters and dropped links.
- `KVStateMachine({ values,snapshot } = {})`: `get(key)` → value or `null`; `apply(command)`/`execute()` → `{ ok,result }` for `get`, `put`, `delete`, and `cas`; `snapshot()` → serializable values; `restore(data)` → this; `getState()` → plain object.

### Cluster driver

`RaftSimulator(options)` also accepts a cluster-size number or node-ID array plus extra options. Options: `nodeIds`, `nodes`, `clusterSize`/`size = 3`, `seed = 1`, `random`, `network`, `persistedStates`, `electionTimeoutMs = [100,200]` (number or pair), `heartbeatIntervalMs = 25`, `snapshotThreshold = 0`, `maxEntriesPerAppend = 100`, `maxInflightAppends = 8`, `autoStart = true`, and network options `minLatencyMs`, `maxLatencyMs`, `dropRate`, `duplicateRate`, `reorderProbability`.

Getters `now`/`eventCount` → virtual time/event count. `start()` → boolean; `schedule(time,type,data)`/`scheduleEvent()` → event; `step()` → processed event or `null`; `runUntil(target,{ maxEvents = 100000 } = {})`, `runFor(duration,options)`, `run(maxEvents = 1000)` → event count; `waitForLeader({ timeoutMs = 5000,nodeIds } | timeoutMs)` → leader; `getLeader()` → leader or `null`.

`submit(clientId,type,key,arg,{ nodeId,atTime } = {})` also accepts one operation object; `submitOperation()`/`clientOp()` are aliases and `propose(nodeId,operation)` supplies the node. All return numeric `opId`. `waitForCommit(opId,{ timeoutMs = 5000 } | timeoutMs)` → copied history record. `crashNode(id)`/`restartNode(id)` → boolean; `scheduleRestart(id,delayMs)` → event; `partition`, `isolate`, `dropLink`, `healAll` → simulator; `compactLog(nodeId,upToIndex?)`/`compact()` → snapshot.

`verifySafety()`/`checkInvariants()`/`checkSafety()`/`assertSafety()` → `{ ok,electionSafety,logMatching,stateMachineSafety,leaderCompleteness }`; violations throw `SafetyViolationError(invariant,message,details)` with `invariant` and `details`. `exportTrace(limit?)` → copied trace; `formatTrace(limit?)` → string; `getState()` → full deterministic state; `exportState()` → stable string.

This module also exports a legacy `checkLinearizability(history)` → `{ ok,linearization }` and `isLinearizable(history)` → boolean for successful completed simulator KV operations. The richer checker is in `linearizability.mjs`.

## `src/raft/linearizability.mjs`

`kvRegisterSpec` and `counterSpec` are frozen sequential specifications. Custom specs support `name`, `initialState`, `apply`/`step`, `cloneState`, `stateHash`, `equals`, `partitionByKey`, and `independentKeys`.

Checker options are `{ spec = kvRegisterSpec,maxSteps = 1000000,partitionByKey,includeIncomplete = false,includeRejected = false }`; `spec` also accepts `kv`, `counter`, or a custom spec directly.

- `checkLinearizability(history,options,extraOptions)` → `{ linearizable:true,linearizationOrder }` or `{ linearizable:false,counterexample,reason }`; `isLinearizable()` → boolean.
- `detectStaleReads(history)` → `[{ read,writes,expectedValues,actual }]`.
- `checkStrictSerializability(...)` / `verifyStrictSerializability(...)` → strict result with `strictSerializable`, `ok`, `linearizable`, `staleReads`, and either order or counterexample/reason.
- `historyToASCII(history,{ width = 80 } = {})` / `historyToAscii` → string; `historyToSVG(history,{ width = 1000,rowHeight = 30,labelWidth = 260 } = {})` / `historyToSvg` → standalone SVG string; `visualizeHistory(history,{ format = 'ascii',...options })` selects either renderer.

History operations accept `opId`/`id`, `type`/`op`, `key`, `arg`/`value`, `result`/`output`, invocation/completion aliases, and `ok`; normalized completed operations contain `opId`, `type`, `arg`, `result`, `invokeTime`, and `completeTime`.

## `src/raft/multi-raft.mjs`

`TransactionError(code,message,details = {})` exposes `code` and `details`.

`TimestampOracle(start = 0)` (alias `TSO`): `next()`/`nextTimestamp()` → next timestamp; `now` → current; `advanceTo(timestamp)` → current.

`MVCCStateMachine({ values,snapshot } = {})`: `get(key,snapshotTs?)` → value or `null`; `getLock(key)`/`getWrite(key,startTs)` → copied record or `null`; `getLocks()` → sorted locks; `apply(command)`/`execute()` → `{ ok,result }` for `get`, `put`, `delete`, `prewrite`, `commit`, `rollback`; `snapshot()` → serializable snapshot; `restore(snapshot)` → this; `getState(snapshotTs?)` → visible values object.

`MultiRaftShard(cluster,id,start,end,nodeIds,simulatorOptions,snapshot = null)`: `containsHash(hash)` → boolean; `getLeader()`/`waitForLeader(options)` → node; `store(nodeId)` → state machine; `canonicalStore()` → leader state machine; `submit(operation,{ maxRetries,nodeId,preferredNodeId,leaderTimeoutMs = 5000,clientId = 'multi-raft',timeoutMs = 5000 } = {})` → history record; `quiesce(timeoutMs = 10000)` → `void`.

`PercolatorTransaction(cluster,{ startTs,primaryKey,id } = {})`: `get(key)` → value or `null`; `set(key,value)`/`put()`/`delete(key)` → this; `prewrite()`, `commitPrimary()`, `commitSecondaries()`, `commit(options)`, `rollback()` → Percolator result object. Commit options are described below.

`MultiRaftCluster` (default) options: `replicationFactor = 3`, `shardCount = 4`, `nodeCount = max(12,replicationFactor)`, `nodeIds`, `ring`, `replicas = 64`, `hash = 'murmur3'`, `tso`, `seed = 1`, `simulatorOptions`, `shards` (`{id,start,end}[]`), and initial `values` object/Map.

- Routing/Raft: `route(key)`/`shardForKey()`/`getShard()` → shard; `getShardId(key)` → string; `getLeader(shardOrKey)`/`leaderFor()`/`waitForLeader(shardOrKey,options)` → node; `propose(key,operation,options)` → history record.
- Direct KV: `put(key,value,options)`/`set()` → stored value; `get(key,{ snapshotTs,...submitOptions } = {})`/`read()` → value or `null`; `delete(key,options)` → `true`. Submit options are those of `MultiRaftShard.submit`.
- Transactions: `beginTransaction({ startTs,primaryKey,id } = {})`/`begin()` → transaction; `commitTransaction(tx,options)`/`rollbackTransaction(tx)` → result; `executeTransaction(mutations,options)`/`transaction()` accepts callback, transaction, Map, operation array, or object; `transfer(fromKey,toKey,amount,options)` → result. Commit options: `crashBeforePrimaryCommit`, `crashAfterPrimaryCommit`, `asyncSecondaryCommit`/`asyncSecondaries`.
- Recovery: `flushSecondaryCommits()`/`runPendingCommits()` → result array; `getLock(key)`/`getWriteRecord(key,startTs)` → record or `null`; `recoverTransaction(primaryKey,startTs)` → roll-forward/back result; `resolveOrphanLock(key)`/`resolveLock()` → recovery result.
- Faults/topology: `crashNode(shardId,nodeId)`/`restartNode()` → boolean; `step()`/`runFor(durationMs)` → event count; `healAll()` → `void`; `splitShard(shardId,splitKey?,{ newShardId,nodeIds } = {})`/`split()` → split statistics; `rebalanceShard(shardId,nodeIds?)` → replacement shard.
- Views: `entries()` → sorted key/value pairs; `getAll()` → values object; `getState()` → timestamp, nodes, shards, transactions, and pending-commit count.

## `src/server/resp-codec.mjs`

`RESPParser` (default; alias `RespParser`) options and defaults: `maxBulkLength = 64 MiB`, `maxArrayLength = 1000000`, `maxLineLength = 64 KiB`, `maxBufferLength = max(maxBulkLength + 65536,maxLineLength + 1024)`, `maxDepth = 128`. `bufferedBytes` → unread count; `push(stringOrBytes)` / `feed()` / `write()` → decoded value array; `reset()` → `void`. Bulk values are `Buffer`, simple strings are strings, errors are `RESPError`, maps are `Map`, and sets are `Set`.

`RESPSimpleString(value)` (alias `SimpleString`) holds `value`; `simpleString(value)` constructs one. `encodeRESP(value,{ protocol|version = 2 } | protocol)` / `encode` → `Buffer`; `encodeCommand(args)` → RESP2 command `Buffer`. `RESPEncoder(options)` (alias `RespEncoder`) has instance `encode(value)` and static `encode(value,options)` → `Buffer`.

`RESPProtocolError(message)` extends `Error` with `code = 'ERR_RESP_PROTOCOL'`; `RESPError(message)` represents a wire/server error rather than a parser failure.

## `src/server/resp-server.mjs`

`globMatch(pattern,value)` → boolean, supporting `*`, `?`, backslash escapes, character classes/ranges, and `^` negation. `compileGlob(pattern)` → reusable `(value) => boolean` matcher with the same semantics, tokenizing the pattern once for multi-key matching.

`RESPServer` (alias `RespServer`, default) and `createRESPServer(store,options)` require an open LSM-compatible store. Options: `now = Date.now`, `parser` (RESPParser options), `idleTimeout = 60000` (`socketTimeout`), `frameTimeout = 30000` (`commandTimeout`), `maxQueuedCommands = 10000`, `maxWriteBufferBytes = 64 MiB`, optional `rbac`, and optional `tls` (passed to `loadTlsOptions()`, switching to `node:tls` / `rediss`). Idle and partial-command deadlines close stale sockets; zero disables either deadline. Input chunks are processed with socket backpressure, and clients exceeding the encoded output-buffer ceiling are disconnected. When `rbac` is configured, `AUTH token` or `AUTH username password` establishes a per-client session, every later command revalidates that session, data commands enforce `kv:read`/`kv:write`, and `FLUSHDB` requires `admin:compact`. `listen(port = 6379,host = '127.0.0.1')` → `Promise<this>`; `address()` → Node address or `null`; `close()` → `Promise<void>` and does not close the store.

All commands below are case-insensitive. Bulk strings are binary-safe. `integer` means a RESP integer (signed 64-bit where applicable), `bulk/nil` means a Buffer or null, and `array` contains bulk values unless noted.

| Command | Syntax and result |
|---|---|
| Connection/server | `PING [message]` → `PONG` or message; `ECHO message` → bulk; `AUTH token`, `AUTH username password` → `OK` when RBAC is enabled; `HELLO [2|3] [SETNAME name] [AUTH username password]` → map; `INFO [section]` → bulk text; `DBSIZE` → integer; `FLUSHDB [ASYNC|SYNC]` → `OK`; `COMMAND`, `COMMAND COUNT`, `COMMAND INFO [name ...]` → arrays/integers; `CLIENT SETNAME|GETNAME|ID [name]` → `OK`, name/null, or ID; `QUIT` → `OK` then close. |
| Strings | `GET key` → bulk/nil; `SET key value [EX sec|PX ms] [NX|XX]` → `OK`/nil; `MGET key ...` → array; `MSET key value ...` → `OK`; `DEL|EXISTS key ...` → integer; `INCR|DECR key`, `INCRBY|DECRBY key amount` → integer; `APPEND key value`, `STRLEN key` → integer. |
| Expiration/keyspace | `EXPIRE key seconds`, `PERSIST key` → 0/1; `TTL key` → seconds, `-1` no expiry, `-2` missing; `KEYS pattern` → key array; `SCAN cursor [MATCH pattern] [COUNT positive]` → `[nextCursor,keys]`. |
| Hashes | `HSET key field value ...` → fields added; `HGET key field` → bulk/nil; `HMGET key field ...` → array; `HGETALL key` → flat RESP2 array or RESP3 map; `HDEL key field ...` → removed count; `HEXISTS key field` → 0/1; `HLEN key` → integer. |
| Lists | `LPUSH|RPUSH key value ...` → length; `LPOP|RPOP key [count]` → bulk/nil or array; `LLEN key` → integer; `LRANGE key start stop` → inclusive range array with negative indexes. |
| Sorted sets | `ZADD key [NX|XX] [GT|LT] [CH] [INCR] score member ...` → added count, changed count with `CH`, or score/nil with `INCR`; `ZREM key member ...` → removed count; `ZSCORE key member` → score bulk/nil; `ZCARD key` → integer; `ZRANGE|ZREVRANGE key start stop [WITHSCORES]` → array; `ZRANGEBYSCORE key min max [WITHSCORES] [LIMIT offset count]` → array, with `(score` exclusive and `+inf`/`-inf` bounds. |
| Pub/Sub | `SUBSCRIBE|PSUBSCRIBE channelOrPattern ...` → subscription frames; `UNSUBSCRIBE|PUNSUBSCRIBE [channelOrPattern ...]` → unsubscription frames; `PUBLISH channel message` → receiver count. |
| Transactions | `MULTI` → `OK`; commands → `QUEUED`; `DISCARD` → `OK`; `EXEC` → result array including per-command errors. |

Wrong types use `WRONGTYPE`; malformed syntax, integers, floats, cursors, and command arity use `ERR`; unsupported HELLO versions use `NOPROTO`.

## `src/server/http-server.mjs`

`HTTPServer` (aliases `HttpServer`, default) and `createHTTPServer` / `createHttpServer` accept `(store,options)` or `({ store,...options })`. Options: `store`, `tsdb`, `raft`/`cluster`/`simulator`, `maxBodyBytes = 1 MiB` (`maxBodySize`), `sseIntervalMs = 1000` (`eventsIntervalMs`), `sseMaxBufferBytes = 1 MiB`, `headersTimeout = 60000`, `requestTimeout = 300000`, `keepAliveTimeout = 5000`, `connectionsCheckingInterval = 30000`, `socketTimeout = 0` (`idleTimeout`), `authToken = null` (`bearerToken`/`token`), optional `rbac`, optional `tls` (passed to `loadTlsOptions()`, switching to `node:https`), optional `governance` (a `Governance` instance, compatible middleware, or governance options), `corsOrigin = '*'`, `dashboard` (HTML string, function, or false/non-string for JSON service description), and `dashboardTitle = 'AegisDB · Monitoring'`. The timeout values are milliseconds and configure Node's corresponding HTTP/socket deadlines. With `rbac`, bearer tokens are verified as RBAC sessions and routes enforce `kv:read`, `kv:write`, `sql:query`, `tsdb:ingest`, and `admin:compact` as applicable. Optional governance adds tenant/client admission, SQL/PromQL slow-query capture, governance stats, and Prometheus counters without changing callers that omit it. If a client disconnects while asynchronous admission is pending, a subsequently allowed admission is completed immediately so its load/circuit reservation is released even though the response has already closed. SSE clients whose buffered output exceeds `sseMaxBufferBytes` are closed and have all listeners/timers removed.

`listen(port = 8080,host = '127.0.0.1')` → `Promise<this>`; `address()` → Node address or `null`; `stats()`/`metricsSnapshot()` → process, HTTP, LSM, TSDB, and Raft snapshot; `prometheus()` → Prometheus text; `close()` → `Promise<void>` and does not close attached components. If authentication is configured, all routes except health/readiness require `Authorization: Bearer <token>`.

| Route | Request and successful response |
|---|---|
| `GET /` | Dashboard HTML, or service/endpoint JSON when dashboard is non-string. |
| `GET /healthz` | `{ status:'ok',healthy:true }`. |
| `GET /readyz` | 200 `{ status:'ready',ready:true }`, or 503 when closing/a component is closed. |
| `GET /metrics` | Prometheus text exposition format 0.0.4. |
| `GET /api/v1/stats` | Same object as `stats()`. |
| `GET /api/v1/events` | SSE `event: metrics` with JSON stats immediately and every configured interval. |
| `GET /api/v1/raft/status` | `{ status:'ok',raft }`; requires attached Raft. |
| `GET /api/v1/kv?prefix=&limit=` | `{ entries,items,count,prefix,limit }`; limit defaults to 100 and is at most 10000. Values include UTF-8 and base64. |
| `GET /api/v1/kv/:key` | `{ key,value,valueBase64,encoding:'utf8' }` or 404. |
| `PUT /api/v1/kv/:key` | Raw body, or JSON `{ value }` / `{ valueBase64 }` / `{ value,encoding:'base64' }`; returns `{ status,key,sequence,bytes }`. |
| `DELETE /api/v1/kv/:key` | `{ status,key,deleted }`. |
| `POST /api/v1/sql` | JSON `{ query,params? }`; returns the QueryExecutor result. |
| `POST /api/v1/admin/explain` | Same body; adds `EXPLAIN` when absent. |
| `POST /api/v1/promql/query` | JSON `{ query,time? }` (`timestamp`/`ts` aliases); returns `{ status:'success',data }`. |
| `POST /api/v1/promql/query_range` | JSON `{ query,start,end,step }` (`startTs`,`endTs`,`stepMs` aliases); step is milliseconds or PromQL duration; same envelope. |
| `POST /api/v1/tsdb/ingest` | One `{ metric,labels,timestamp|ts,value }`, an array, or `{ samples|records|batch:[...] }`; 201 with ingestion count and optional sample. |
| `POST /api/v1/admin/flush` | Flushes attached LSM and TSDB; returns `{ status,lsm,tsdb }`. |
| `POST /api/v1/admin/compact` | Compacts attached engines; same result shape. |

`OPTIONS` returns 204 with CORS headers. Errors are JSON `{ error,code,...details }`: 400 for malformed URLs/JSON/keys/base64/query/timestamps/steps/limits and query syntax/execution; 401 `UNAUTHORIZED`; 403 `PERMISSION_DENIED`; 404 `NOT_FOUND`/`KEY_NOT_FOUND`; 405 `METHOD_NOT_ALLOWED`; 413 `BODY_TOO_LARGE`; 429 for rate and quota rejection with retry hints and `Retry-After` when a time-based delay is known; 503 for unconfigured storage/TSDB/Raft, an open circuit, or load shedding; 500 `INTERNAL_ERROR` otherwise. More specific codes include `INVALID_URL`, `INVALID_JSON`, `INVALID_VALUE`, `INVALID_BASE64`, `INVALID_INGEST`, `SQL_SYNTAX_ERROR`, `SQL_QUERY_ERROR`, `PROMQL_SYNTAX_ERROR`, and `PROMQL_QUERY_ERROR`.

## `src/server/governance.mjs`

All limiter and quota decisions are immutable objects with `allowed`, `code`, `reason`, `retryAfterMs`, `retryAfterSeconds`, `limit`, `remaining`, `usage`, `resource`, `scope`, and `resetAt`. A null retry delay means usage must be reduced or configuration changed because time alone cannot restore capacity. `clock`/`now` callbacks return nonnegative finite milliseconds and make all timing deterministic. `TenantRateLimiter`, `QuotaEnforcer`, `LoadSheddingGuard`, and `GovernanceMiddleware` alias `RateLimiter`, `QuotaManager`, `LoadShedder`, and `Governance`, respectively.

### Errors and rate limiting

`GovernanceError(message,{ code,status,retryAfterMs,details,cause } = {})` extends `Error` and exposes those fields plus `retryAfterSeconds`, `retryAfter`, and `toJSON()`. `RateLimitError`, `QuotaExceededError`, `CircuitOpenError`, and `LoadShedError` specialize the code, message, and HTTP status (429 for the first two and 503 for the latter two).

`TokenBucket({ capacity = 100,refillRatePerSecond,refillRate,tokensPerSecond,initialTokens,clock,now } = {})` starts full unless `initialTokens` is supplied. Rates are tokens per second. Getters `tokens` and `lastRefill` expose current state. `consumeWithDetails(cost = 1)` attempts a weighted consumption and returns a decision; `tryConsume()`/`consume()`/`allow()` return only its boolean; `retryAfterMs(cost)` computes the current delay; `refill()` applies elapsed time; `reset()` restores capacity; `stats()` returns counters and available tokens. Positional construction `(capacity,refillRatePerSecond,clock)` is equivalent.

`SlidingWindowRateLimiter({ limit = 100,maxRequests,windowMs = 1000,maxKeys = 10000,clock,now } = {})` retains exact weighted event timestamps independently per key. Getter `size` reports active keys. `consumeWithDetails(key = 'default',cost = 1)`, `tryConsume()`, `consume()`, `allow()`, `reset(key?)`, and `stats()` mirror the token-bucket API, with `reset()` clearing all keys when omitted. Positional construction is `(limit,windowMs,clock)`.

`RateLimiter` combines independent tenant and client limits; client identities are namespaced by tenant. Successful upstream reservations are rolled back if a later combined admission check rejects the request. Options include `tokenBucket` and `slidingWindow` option objects or `false`, top-level `capacity`, `refillRatePerSecond`/`refillRate`/`tokensPerSecond`, `initialTokens`, `limit`/`maxRequests`, `windowMs`, `maxBuckets`/`maxKeys`, and `clock`/`now`. `consumeWithDetails({ tenant|tenantId,client|clientId,cost })` returns the first rejection scope; `check()`/`checkRequest()` are aliases; `allow()`/`tryConsume()`/`consume()` return booleans; `reset()` clears all limiter state; `stats()` reports both dimensions.

### Quotas and slow queries

`QuotaManager` enforces `maxKeys`, `maxMemoryBytes`, and `maxQps`; aliases are `keys`/`keyLimit`, `memoryBytes`/`memory`/`memoryLimit`, and `qps`/`qpsLimit`. Constructor options also include `defaultQuota`, `defaults`, `limits`, `tenants`/`tenantQuotas`, `qpsWindowMs = 1000`, `maxTenants = 10000`, and `clock`/`now`. `setQuota(tenant,limits)`/`setTenantQuota()` installs an override that inherits unspecified defaults; `getQuota(tenant)` returns effective limits. `check({ tenant|tenantId,keys|keyCount,keysDelta|keyDelta,memoryBytes,memoryDelta,cost })` and `consume()` return decisions; `allow()` returns a boolean; `enforce()` throws on rejection. Getter `needsUsage` reports whether key/memory usage is required; `stats()` returns live quota counters.

`sanitizeQuery(query,{ maxLength = 4096 } = {})` removes quoted literals, bearer and compact tokens, URL credentials, sensitive assignments, and controls before truncating. `SlowQueryLog({ capacity = 1000,thresholdMs = 1000,slowQueryThresholdMs,maxQueryLength = 4096,clock,now } = {})` is a bounded ring. `record(entry)` accepts `{ query|queryText,durationMs|duration,principal,engine,tags,timestamp? }`; positional `record(query,durationMs,principal,engine,tags)` is equivalent. Entries below threshold return null; retained entries are frozen and expose `sequence`, ISO `timestamp`, `durationMs`, sanitized `query`/`queryText`, `principal`, `engine`, and frozen `tags`. `append()`/`log()`/`add()` alias `record()`.

Slow-log getters `size`/`length`, `sequence`, `evicted`, `lastEntry`, and `entries` expose bounded oldest-to-newest state. `toArray()` returns the frozen entry array; `[Symbol.iterator]()` iterates it; `clear()` empties the ring without resetting its sequence; `stats()` reports recorded, ignored, and evicted totals.

### Circuit breaking, load shedding, and facade

`CircuitBreaker({ failureThreshold = 5,resetTimeoutMs = 1000,resetTimeout,halfOpenMaxAttempts = 1,successThreshold = 1,clock,now } = {})` implements closed/open/half-open states. Getters `state` and `openedAt` expose state. `beforeRequest()`/`check()` return admission and reserve a half-open probe; `allow()` returns its boolean. `recordSuccess()`, `recordFailure()`, and `recordNeutral()` complete or release attempts; `open()`, `close()`, and `reset()` control state explicitly; `execute(operation)` runs an async operation with outcome recording; `stats()` returns live counters.

`LoadShedder({ maxInFlight = Infinity,maxMemoryBytes = Infinity,maxHeapUsedBytes,highWaterMark = 1,lowWaterMark = 0.8,retryAfterMs = 100,memoryUsage = process.memoryUsage,memoryMetric = 'heapUsed',clock } = {})` sheds at high concurrency/memory and recovers below both low watermarks. Getters `inFlight` and `shedding` expose current state. `check()` returns a non-mutating admission decision; `tryAcquire()` adds an idempotent `release()` on success; `acquire()` returns `release()` or throws; `stats()` reports current load and counters.

`Governance(options)` and `createGovernance(options)` compose all primitives. Options are `clock`/`now`, `rateLimit` or a `rateLimiter` instance/config, `quota`/`quotas`, `slowQuery`/`slowQueries` or `slowQueryLog`, `circuit`/`circuitBreaker`, `loadShedding`/`loadShedder`, `usageProvider`/`usage`, and `excludePaths`. `checkRequest(context)` synchronously checks quota and rate limits. `admit(context)` asynchronously reserves load/circuit capacity and returns a decision with idempotent `finish(outcome)` on success or an `error` on rejection. `check()` and `allow()` release successful admissions neutrally; `enforce()` throws a typed rejection; `execute(context,operation)` finishes with the operation outcome. `recordQuery()` delegates to the slow-query ring; `shouldGovern(path)` applies exclusions; `stats()` returns a unified live snapshot; `prometheus()` returns Prometheus-ready counters and gauges. `Governance` is the default export.

## `src/server/dashboard.mjs`

`renderDashboardHtml({ title = 'AegisDB · Monitoring' } = {})` (also default) → a complete self-contained HTML string. The title is HTML-escaped; runtime dashboard data is fetched from the HTTP API.

## `src/cli/aegis-cli.mjs`

Invocation: `node src/cli/aegis-cli.mjs [--data dir] [--exec command] [--format json|table|csv]`. `--help`/`-h` prints usage. Options also accept `--name=value`.

| Export | Signature and return |
|---|---|
| `CliError` | `(message)` → CLI usage/format error class. |
| `tokenizeCliCommand` | `(line)` → shell-like tokens with single/double quotes and escapes. |
| `isSqlComplete` | `(sql)` → boolean; understands quotes, brackets, and line/block comments. |
| `formatTable` / `formatCsv` | `(columns,values)` → formatted string; table cells escape terminal control characters. |
| `formatCliResult` | `(result,format = 'table')` → string; JSON serializes acyclic `result.data` up to 128 nesting levels. |
| `executeCliCommand` | `(ctx,line)` → `Promise<result>` with `data`, `output`, `command`, `format`, `elapsedMs`, and optional table fields/`quit`. Context: `store`/`db`, `executor`, `tsdb`, `promql`/`promqlExecutor`, `format`, `timing`, `now`. |
| `runRepl` | `(ctx,{ input,output,error,banner = true } = {})` → `Promise<void>`; context also supports `historySize = 1000`. |
| `parseCliArguments` | `(argv)` → `{ data,exec,format,help }`. |
| `main` | `(argv = process.argv.slice(2),{ stdout,stderr,stdin } = {})` → `Promise<0|1>`; opens/closes both stores and returns 1 on command or close failure. |

Dot-commands:

| Command | Behavior |
|---|---|
| `.help` | Lists this command reference. |
| `.tables` | Lists SQL tables, columns, primary keys, and indexes. |
| `.stats` | Shows LSM and, when attached, TSDB diagnostics. |
| `.flush` | Flushes all pending LSM MemTables. |
| `.compact [full]` | Runs one compaction pass or drains all levels. |
| `.checkpoint <destDir>` | Creates an LSM checkpoint in an empty directory. |
| `.get <key>` | Reads a UTF-8 key. |
| `.put <key> <value>` | Writes a UTF-8 value; spaces are preserved. |
| `.del <key>` | Deletes a key and reports prior existence. |
| `.scan [prefix] [limit]` | Scans in byte order with optional prefix/limit. |
| `.explain <sql>` | Prints logical and physical SQL plan trees. |
| `.promql <expr> [start] [end] [step]` | Instant query with no temporal arguments, otherwise range query; accepts `now`, integer milliseconds, ISO timestamps, and duration steps. |
| `.inspect-sst <path>` | Verifies footer, metadata, index, filter, and all data-block checksums. |
| `.inspect-wal <path>` | Non-strict WAL recovery with torn-write diagnostics. |
| `.quit` / `.exit` | Leaves the REPL. |

## `src/engine/aegis-engine.mjs`

`AegisEngine` is the default export and cohesive owner of the LSM store, TSDB, optional B+Tree and CDC, enabled auxiliary indexes, column files, security facades, and network servers. `open(directory, options)` and `createAegisEngine` alias static `AegisEngine.open()`; `directory` may instead be an options object containing `directory`, `dir`, or `path`. The constructor and instance `open()` support explicit two-stage startup. Getters `closed`, `opening`, and `closing` expose lifecycle state.

Options include `syncOnWrite`; component objects or instances `store`/`lsm`, `tsdb`, `btree`, `search`/`bm25`, `graph`, `vectors`/`vector`/`hnsw`, `rtree`/`geo`, `cdc`, `rbac`, and `crypto`/`envelope`; plus `http`, `resp`, and `rpc` server defaults. Search, graph, vectors, and RTree default to enabled and accept `false`; vectors default to dimension 3. B+Tree, CDC, RBAC, and encryption are opt-in. Component options are forwarded to their constructors. Engine paths are rooted under `lsm/`, `tsdb/`, `btree.agb`, `search.agbm`, `graph.agpg`, `vectors.aghw`, `rtree.json`, `cdc/`, and `columns/`.

- KV/TSDB facade: `get()` → `Promise<Buffer|null>`; `put()`, `delete()`, and `writeBatch()` → `Promise<number>`; `scan()` → async entries; `ingest()` → `Promise<HeadSample>`. With RBAC, an options object/token is checked for `kv:read`, `kv:write`, or `tsdb:ingest`; `authorize(token, permission, key?)` returns a boolean.
- CDC: `onCDC(listener)` subscribes to mirrored successful LSM changes and returns an unsubscribe function. Event aliases are `cdc` and `change` on the engine `EventEmitter`; engine and direct store write options may attach a string or safe-integer `transactionId` to mirrored events.
- Servers: `startServer(protocol, options|port, host?)` and `stopServer(protocol)` manage `http`, `resp`, or `rpc`. Aliases are `startHTTP`/`startHttp`/`startHTTPServer`, `startRESP`/`startResp`/`startRESPServer`, `startRPC`/`startRpc`/`startRPCServer`, and corresponding `stopHTTP`/`stopHttp`/`stopHTTPServer`, `stopRESP`/`stopResp`/`stopRESPServer`, `stopRPC`/`stopRpc`/`stopRPCServer`. `startServers(configurations)` starts configured protocols and rolls back partial startup; `stopServers()` attempts all stops and rethrows the first error. Starting an already-running protocol returns the same server.
- Maintenance: `flush()` flushes LSM, TSDB, and optional B+Tree; `compact(options)` compacts LSM and TSDB; `stats()` returns component/server snapshots.
- Columns: `openColumnFile(path)`, `writeColumnFile(path, schema, rows, options)`, and `createColumnWriter(path, schema, options)` delegate to the engine-owned manager. Relative paths are rooted in `columns/`.
- Persistence: `checkpoint(emptyDestination)` serializes checkpoints, flushes TSDB/B+Tree/column writers, copies enabled persistent components and CDC state, writes `engine.json`, and returns `{ directory, sequence, lsm, files }`. The completed LSM checkpoint sequence is the CDC watermark: mirrored events above it are excluded, direct events are retained, the copied high-water state remains valid, and consumer offsets are capped at that watermark. Built-in auxiliary indexes are serialized synchronously into one coordinated generation before their atomic saves begin; supplied custom indexes without serializers retain their normal `save()` behavior. Each capture is built in a sibling `.checkpoint-tmp` staging directory and atomically renamed into place; failures remove staging and leave the destination absent so the same destination can be retried. `close()` is idempotent, stops servers before components, waits for queued checkpoints (including failed ones), persists auxiliary state, drains queued store writes before closing CDC so their mirrored events are retained, attempts every component close, and rethrows the first encountered error.

`ColumnFileManager` exposes `resolve(path)`, `open(path)`, `createWriter(path, schema, options)`, `write(path, schema, rows, options)`, `finish()`, `stats()`, and `close()`. It tracks readers/writers/files, finishes writers before closing readers, and makes relative paths engine-local. Startup failure closes components already acquired; the engine does not reopen after close.

## `src/engine/index.mjs`

Re-exports `AegisEngine`, `ColumnFileManager`, `open`, and `createAegisEngine` from `src/engine/aegis-engine.mjs`; the default is `AegisEngine`. There are no additional methods or options.

## `src/btree/page-file.mjs`

Constants are `PAGE_SIZE = 4096`, `PAGE_HEADER_SIZE`/`HEADER_SIZE = 32`, `PAGE_DATA_SIZE`, `PAGE_MAGIC`, `BTREE_FILE_MAGIC`, `PAGE_FORMAT_VERSION = 1`, `METADATA_PAGE_COUNT = 2`, `METADATA_PAYLOAD_SIZE = 48`, `NO_PAGE = 0`, and page tags `PAGE_TYPE_METADATA`, `PAGE_TYPE_FREE`, `PAGE_TYPE_LEAF`, `PAGE_TYPE_INTERNAL`, and `PAGE_TYPE_DATA`. `pageChecksum(page)` computes the page checksum; `encodePage(pageId, type, payload)` and `decodePage(page, expectedPageId?)` implement the checked binary page format.

`PageFile` is the default export. Static `open(path, options)` and instance `open()` initialize/recover the dual metadata pages; `syncOnWrite` controls synchronous persistence. Getters include `closed`, `pageSize`, `pageCount`, `freeHead`, `nextPageId`, `metadata`, and `stats`. `readPage()`/`readPayload()` read checked pages; `writePage()` writes one page; `allocatePage()`/`allocPage()` and `freePage()` manage free-list pages; `commitMetadata()`/`updateMetadata()` atomically publish metadata; `flush()`/`sync()`/`atomicFlush()` persist pending state; `close()` releases the handle, retaining it for retry when closing fails. Errors are `PageFileError`, `PageFileClosedError`, `PageCorruptionError`, and `PageChecksumError`.

## `src/btree/buffer-pool.mjs`

`BufferPool` is the default export, constructed over a `PageFile` with `capacityPages` and LRU-K eviction. Dirty/invalidation operations accept `dirty` and `force` controls. Getters `size`, `closed`, `hits`, `misses`, `stats`, and `metrics` expose occupancy and counters; `getStats()` returns a snapshot. `getPage()`/`fetchPage()`/`pinPage()`/`get()` fetch and pin; `putPage()` updates a cached page; `newPage()` allocates; `unpinPage()`/`unpin()` release pins; `markDirty()`/`setDirty()`, `isDirty()`, and `pinCount()` manage frame state. `flushPage()`, `flushAll()`/`flush()`, `invalidatePage()`, `deletePage()`, `clear()`, and `close()` handle persistence, invalidation, and shutdown. Errors are `BufferPoolError`, `BufferPoolFullError`, `PagePinnedError`, and `BufferPoolClosedError`.

## `src/btree/btree.mjs`

`compareKeys()`/`compareBinaryKeys()` compare binary keys. `encodeNode(pageId, type, entries, links)` and `decodeNode(raw, expectedType?)` encode checked leaf/internal node payloads. `BPlusTree` (alias `BTree`, default) supports static/instance `open()`, getters `rootPageId`, `height`, `size`/`count`, and `closed`, point methods `get()`, `has()`, `put()`/`set()`, and `delete()`/`remove()`, ordered `scan()`/`range()`/`entries()` async iteration, plus `flush()`, `stats()`, and `close()`. Options include `syncOnWrite`, `capacity`/`bufferCapacity`/`poolCapacity`, and `lruK`; scans accept `inclusiveStart`, `inclusiveEnd`, `reverse`, `limit`, and `prefix`. Errors are `BPlusTreeError`, `BPlusTreeClosedError`, and `BPlusTreeCorruptionError`.

## `src/search/analyzer.mjs`

`DEFAULT_STOP_WORDS` (aliases `STOP_WORDS`, `STOPWORDS`) is the frozen English stop-word list. `normalizeToken(value, options)` normalizes Unicode/case; `porterStem()`/`stem()` applies Porter stemming. `Analyzer` exposes `tokenize()`, `tokenizeWithOffsets()`, `analyze()`, and `toJSON()`; options configure `lowercase`, `stopwords`/`stopWords`, stemming, minimum/maximum token lengths, offsets, and n-gram `join` separators. Functions `tokenize()` and `analyze()` provide one-shot analysis. `generateNGrams()`/`ngrams()`/`ngram()` builds n-grams, `characterNGrams()` handles characters, and `tokenNGrams()` handles token sequences with padding options.

## `src/search/bm25-index.mjs`

`levenshtein(left, right, maxDistance)`/`editDistance()` computes bounded edit distance. `BM25Index` is the default export; options include `k1 = 1.2`, `b = 0.75`, `defaultOperator = 'AND'`, `fuzzyMaxDistance = 2`, `maxFuzzyExpansions = 64`, and an `analyzer` instance or analyzer options. Getters are `size`/`documentCount` and `averageDocumentLength`/`avgDocumentLength`.

`addDocument()`/`add()` and `updateDocument()`/`update()` upsert `{id,text|content,metadata}` or positional documents; `deleteDocument()`/`delete()`/`remove()` tombstone IDs; `hasDocument()` and `getDocument()`/`get()` inspect them. `search(query, options)` supports boolean/phrase/fuzzy matching with `maxEditDistance`/`fuzzyDistance`, ranking, offsets, limits, and snippets configured by `snippetLength` and `highlightTag`; `highlight()` and `getSnippet()` return highlighted excerpts. `stats()` reports index counters. `toJSON()`, `serialize()`/`toBuffer()`, static `deserialize()`/`fromBuffer()`, and `save()`/static `load()` provide JSON-safe and checksummed binary persistence. `save(path, { data })` optionally writes already-serialized bytes instead of serializing the live index.

## `src/graph/graph-store.mjs`

`GraphStore` is the default in-memory property graph. Getters `vertexCount`, `edgeCount`, `order`, and `size` report cardinality. Vertex methods are `addVertex()`/`createVertex()`, `hasVertex()`, `getVertex()`, `vertexIds()`, `getVertices()`, `verticesByLabel()`, `updateVertex()`/`setVertexProperties()`, and `deleteVertex()`/`removeVertex()`. Edge methods are `addEdge()`/`createEdge()`/`connect()`, `hasEdge()`, `getEdge()`, `edgeIds()`, `getEdges()`, `edgesByLabel()`, `updateEdge()`/`setEdgeProperties()`, and `deleteEdge()`/`removeEdge()`.

Traversal accessors are `outEdges()`/`getOutEdges()`, `inEdges()`/`getInEdges()`, `incidentEdges()`, `neighbors()`, `outNeighbors()`, and `inNeighbors()`. `batch()`/`applyBatch()`/`writeBatch()`/`mutate()`/`transaction()`/`atomic()` apply all-or-nothing mutations; `clear()` empties the graph. Persistence methods are `toJSON()`/`serializeJSON()`/`toJSONString()`, `toBinary()`/`serializeBinary()`/`serialize()`, `clone()`, `save()`/`saveJSON()`/`saveBinary()`, and `stats()`. With the default `sync:true`, atomic saves fsync file contents and the destination directory; `sync:false` skips both fsync operations. Static `fromJSON()`, `fromBinary()`/`deserialize()`, `load()`/`open()`/`fromFile()` restore snapshots. Automatic edge IDs reject exhaustion of the safe-integer counter, including during snapshot recovery, instead of ceasing to advance. Mutation options include `merge`, `required`, `detach`, and `directed`; serialization accepts `format`, `space`, and `sync`. `save(path, { data })` can persist pre-captured serialized content without reserializing the live graph. Vertex, edge, and pattern values reject cyclic or excessively nested properties with structured errors. Errors are `GraphStoreError`, `DuplicateVertexError`, `DuplicateEdgeError`, `VertexNotFoundError`, `EdgeNotFoundError`, and `GraphCorruptionError`.

## `src/graph/algorithms.mjs`

Traversal exports are `bfs()`/`breadthFirstSearch()`, `dfs()`/`depthFirstSearch()`, and `bidirectionalBFS()`/`bidirectionalSearch()`. Paths/components are `dijkstra()`/`shortestPath()`, `connectedComponents()`/`weaklyConnectedComponents()`, `stronglyConnectedComponents()`/`tarjan()`/`tarjanSCC()`, and `topologicalSort()`/`topologicalOrder()`. `pageRank()` computes weighted iterative ranks. `kHopDistances()` and `kHop()`/`kHopNeighbors()`/`neighborhood()` support bounded directed traversal. Options select direction, edge labels, `maxDepth`, a `visit` callback, `weightProperty`, PageRank `dampingFactor`/`damping`, `tolerance`, `maxIterations`, `exact`, and `includeStart` where applicable. `GraphAlgorithmError` and `GraphCycleError` describe invalid algorithms and cyclic topological input.

## `src/graph/pattern-query.mjs`

`parsePatternQuery(query)` parses the property-graph pattern language; `compilePattern()` returns a reusable `PatternQuery` whose `execute()`, `match()`, and `query()` methods run it with parameters. `executePattern(graph, query, parameters)` is the default export and has aliases `matchPattern`, `patternQuery`, and `queryGraph`; results are matched binding objects in deterministic order. DISTINCT, grouping, and aggregate keys use tagged structural values, preserving distinctions between arrays, objects, strings, and other supported values without delimiter collisions.

## `src/vector/distance.mjs`

`toFloat32Array(input)` validates/copies vectors. `dotProduct()`, `dotProductDistance()`, `squaredL2Distance()`, `euclideanDistance()`, and `cosineDistance()` compute numeric metrics; `dotProductDistanceFloat32()`, `squaredL2DistanceFloat32()`, `euclideanDistanceFloat32()`, and `cosineDistanceFloat32()` are validated Float32 kernels. `normalize()` returns a unit vector. `encodeSQ8()` and `decodeSQ8(encoded, scale)` implement scalar uint8 quantization.

## `src/vector/hnsw.mjs`

`HNSWIndex` (alias `HNSW`, default) is a deterministic approximate nearest-neighbor graph. Options: `dimension`/`dimensions`, `metric = 'cosine'` (also Euclidean/L2 and dot product), `M = 16`, `efConstruction = max(200,M)`, `efSearch = 50`, `seed = 0`, and `levelMultiplier = 1/log(M)`. Getters are `size`, `nodeCount`, `deletedCount`, and `dimensions`.

`has()`/`get()` inspect live vectors; `add()`/`insert()` rejects duplicate live IDs, `addVector()` accepts an entry object, and `upsert()` replaces or inserts; `delete()`/`remove()` tombstones and `clear()` resets. `search(query, k, options)` supports `efSearch` and metadata predicates and returns ranked `{id,distance,metadata}` results. `stats()` reports graph/search counters. `serialize()`, `save()`, static `deserialize()`, `load()`/`open()` implement checksummed persistence. `save(path, { data })` optionally persists pre-captured snapshot bytes. Errors are `HNSWError`, `DuplicateVectorError`, `HNSWSnapshotError`, and `HNSWChecksumError`.

## `src/geo/geohash.mjs`

Constants include `EARTH_RADIUS_METERS`/`EARTH_RADIUS_M`, `WGS84_SEMI_MAJOR_METERS`, `WGS84_SEMI_MINOR_METERS`, `GEOHASH_ALPHABET`, `DEFAULT_GEOHASH_PRECISION = 12`, and `MAX_GEOHASH_PRECISION = 64`. `normalizeLongitude()`, `normalizeLatitude()`, and `toLonLat()` validate/canonicalize coordinates. `encodeGeohash()`/`encode()`, `decodeGeohash()`/`decode()`, and `geohashBounds()`/`bounds()`/`boundingBoxForGeohash()`/`geohashBBox()` implement cells. `neighborGeohash()`/`neighbor()` and `neighborGeohashes()`/`neighbors()`/`getNeighbors()` navigate cells.

`longitudeDelta()`, `haversineDistance()`/`haversine()`, `vincentyDistance()`/`vincenty()`, and `distanceToBoundingBox()`/`distanceToBBox()` calculate angular/ellipsoidal distances. `geohashesForRadius()` with aliases `coverRadius`, `radiusPrefixes`, and `prefixesForRadius` returns a bounded covering prefix set.

## `src/geo/rtree.mjs`

Bounding helpers are `normalizeBBox()`, `bboxArea()`, `bboxIntersects()`, `bboxContains()`, `bboxUnion()`, `pointInPolygon()`, and `bboxIntersectsPolygon()`; `haversineDistance` is re-exported. Boxes are `{minLon,minLat,maxLon,maxLat}` with antimeridian support.

`RTree` (alias `STRTree`, default) accepts `maxEntries = 9` and `minEntries`, or a numeric maximum. Getters: `size`/`count`, defensive `bbox`, and `height`. Mutation: `insert()`, `load()`/`bulkLoad()`, static `bulkLoad()`/`from()`, `remove()`/`delete()`, and `clear()`. Queries: `search()`/`searchEntries()`/`searchBBox()`/`queryBBox()`/`intersects()`, `radiusSearch()`/`searchRadius()`/`withinRadius()`, `polygonSearch()`/`searchPolygon()`/`withinPolygon()`, and `knn()`/`nearest()`/`nearestNeighbors()`/`searchKNN()`; nearest-neighbor options include `withDistances`. `entries()`/`all()` returns stored values and `stats()` reports tree geometry/counters.

## `src/columnar/encodings.mjs`

`COLUMN_TYPES` contains `int32`, `float64`, `string`, and `bool`; `COLUMN_CODECS` maps them to `Int32Codec`, `Float64Codec`, `StringCodec`, and `BoolCodec`. Constants include `COLUMN_CODEC_HEADER_SIZE`, `MAX_COLUMN_VALUES`, `DELTA_HEADER_BYTES`, and encoding IDs `ENCODING_PLAIN`, `ENCODING_RLE`, `ENCODING_DICTIONARY`, and `ENCODING_DELTA`.

`encodeColumn()`/`decodeColumn()` and `encodeValues()`/`decodeValues()` select typed codecs; type-specific pairs are `encodeInt32()`/`decodeInt32()`, `encodeFloat64()`/`decodeFloat64()`, `encodeString()`/`decodeString()`, and `encodeBool()`/`decodeBool()`. Null helpers are `encodeValidityBitmap()`/`decodeValidityBitmap()` and `encodeNullBitmap()`/`encodeNullValidityBitmap()` and `decodeNullBitmap()`/`decodeNullValidityBitmap()`. RLE exports are `encodeRLE()`/`decodeRLE()`, `encodeRunLength()`/`decodeRunLength()`, and `rleEncode()`/`rleDecode()`. Dictionary exports are `encodeDictionary()`/`decodeDictionary()` and `dictionaryEncode()`/`dictionaryDecode()`. Delta exports are `encodeDelta()`/`decodeDelta()`, `encodeDeltaBinary()`/`decodeDeltaBinary()`, `deltaEncode()`/`deltaDecode()`, and `deltaBinaryPack()`/`deltaBinaryUnpack()`. `bitWidth()`, `bitPack()`, and `bitUnpack()` implement exact least-significant-bit-first packing. Malformed counts, widths, payloads, and type mismatches throw `TypeError` or `RangeError`.

## `src/columnar/column-file.mjs`

Constants are `DEFAULT_ROW_GROUP_SIZE = 16384`, `DEFAULT_PAGE_SIZE = 1024`, `COLUMN_FILE_HEADER_SIZE`, `COLUMN_FILE_FOOTER_SIZE`, `COLUMN_PAGE_HEADER_SIZE`, and byte arrays `COLUMN_FILE_MAGIC`/`COLUMN_PAGE_MAGIC`. `ColumnFileFormatError` (alias `ColumnarFormatError`) and `ColumnChecksumError` (alias `ColumnarChecksumError`) describe format/checksum failures.

`ColumnFileWriter` (aliases `ColumnStoreWriter`, `ColumnarWriter`) accepts a schema and options such as `rowGroupSize`, `pageSize`, `columns`, encodings, `bloomFilters`, `bloomFalsePositiveRate`, and metadata. Reader scans accept `where`, `limit`, and `offset`. Getters are `path`/`filePath`, `rowCount`, `rowGroups`, and `finished`; methods are `addRow()`/`add()`/`append()`, `addRows()`/`appendAll()`, `writeRowGroup()`, and `finish()`. Static `write()` and function `writeColumnFile()` write an iterable in one call.

`ColumnFileReader` (aliases `ColumnStoreReader`, `ColumnarReader`, default) uses static `open()`; function `openColumnFile()` is equivalent. Getters: `path`/`filePath`, `fileSize`, `closed`, `schema`, `rowCount`, deeply frozen `metadata` and `rowGroups`/`rowGroupMetadata`, `stats`, `lastScanStats`, and `pageHandles`. `readRowGroup()`, `readColumn()`, `scan()`, `iterate()`/`rows()`, `verifyChecksum()`, and `close()` support materialized/paged reads and validation. Atomic replacement preserves existing readers on their original generation, including on Windows where affected readers are detached from their operating-system file handles before retrying publication. Close rejects new reads, drains active page reads, and retains its file handle after detach/close failure so close can be retried. `mayMatchRowGroup()`/`rowGroupMayMatch()`/`zoneMapMayMatch()` conservatively prune predicates using zone maps and Bloom metadata.

## `src/cdc/cdc-log.mjs`

Record tags are `PUT`, `DELETE`, and `TX_COMMIT`. `CDCLog` (aliases `ChangeDataCaptureLog`, `CDC`, default) persists JSONL events with monotonically increasing LSNs. Static `open({directory|path|filePath,offsetsPath,statePath,maxEntries,syncOnWrite,...})` recovers valid records and rejects malformed tails. Read/page options include `fromLsn`, `afterLsn`, `toLsn`, `beforeLsn`, and `limit`; compaction accepts `preserveConsumers`, `dropDeletes`, and `keepTransactions`. Getters include `closed`, `size`/`length`, `lastLSN`/`currentLSN`, `nextLSN`, `earliestLSN`, `metrics`, and `entries`.

`append(event)` appends a full event; `put(key,value,options)`, `delete(key,options)`, and `commitTransaction()`/`txCommit()`/`commitEvent()` create standard records; `ingest(events)` appends batches. `read()`/`replay()` filters by LSN/type/key; `paginate()`/`page()` returns cursor pages. `trim()`/`retentionTrim()` and `compact()`/`compactByKey()` enforce retention while preserving consumer requirements. Offset methods are `offset()`/`getOffset()`, `commit()`/`acknowledge()`/`ack()`, `resetConsumer()`, `consumerGroups()`, `readGroup()`, `poll()`, `consume()`, and `createConsumer()`. Failed event appends or high-water-state writes restore the previous in-memory event index and LSN and truncate the JSONL log to its prior byte length, so retries reuse the rejected LSN and reopen cannot resurrect the failed event. Failed offset commits/resets restore the previous in-memory cursor so it agrees with durable state and the same event can be retried. Failed trim/compaction rewrites likewise leave the in-memory events, metrics, and durable log unchanged. Automatic `maxEntries` retention failures also roll back the new event, high-water state, metrics, and log bytes before propagating the error. `close()` syncs and closes the log. `CDCConsumer` exposes `offset`, `read()`, `poll()`, `commit()`/`ack()`, and `consume()`. Errors are `CDCError`, `CDCFormatError`, and `CDCConflictError`.

## `src/cdc/materialized-view.mjs`

`MaterializedView` (alias `IncrementalMaterializedView`, default) incrementally projects CDC events into keyed rows and optional grouped aggregates. Definition options select key/value fields, declarative or callback filters, projections, and aggregation rules. Getters are `lastLSN`, `size`/`rowCount`, `groupCount`, and `metrics`.

`apply()`/`applyEvent()` consumes one event; `applyMany()`/`applyBatch()` consumes sequences in LSN order. `put()`/`insert()`, `update()`, and `delete()` apply source-row changes. `get()` returns projected rows, `getSource()` returns source state, `has()` tests keys, `entries()`/`rows()`/`state()`/`getState()` expose copied state, and `query()` evaluates grouped/projected queries. `toJSON()` snapshots state and `clear()` resets it. Static `recompute()` and function `recomputeMaterializedView(events, definition)` rebuild from a replay. `MaterializedViewError` reports invalid definitions, ordering, and projections.

## `src/security/envelope-crypto.mjs`

Constants are `ENVELOPE_MAGIC = 'AEGC'`, `ENVELOPE_VERSION = 1`, `AES_256_GCM`, `KEY_BYTES = 32`, `NONCE_BYTES = 12`, `TAG_BYTES = 16`, `DEFAULT_CONTEXT`, and `DEFAULT_HKDF_INFO`. `generateKey()`/`generateSalt()` generate random bytes with injectable `randomBytes`. `deriveKeyHKDF()`/`hkdf()` derives synchronously using `salt`, `info`, `keyLength`, and `digest`; `deriveKeyScrypt()` with aliases `deriveKeyFromPassword` and `deriveKey` derives asynchronously using `salt`, `cost`, `blockSize`, `parallelization`, `keyLength`, and `maxmem`. Encryption/decryption accepts `purpose` and authenticated `expectedContext`.

`encryptEnvelope()`/`encryptPayload()` and `decryptEnvelope()`/`decryptPayload()` implement versioned AES-256-GCM with context binding. `parseEnvelopeMetadata()` validates and returns header metadata without decrypting. `KeyRing` getters are `activeKeyId`, `size`, `keyIds`, and `keys`; methods are `has()`, `getKeyMetadata()`, defensive `getKey()`, `addKey()`, `rotate()`, `activate()`, `removeKey()`, `encrypt()`, `decrypt()`, and `toJSON()` (metadata only). `EnvelopeCrypto` is the default facade with `activeKeyId`, `addKey()`, `rotate()`, `activate()`, `encrypt()`, and `decrypt()`; `createKeyRing()` constructs a ring. Errors are `EnvelopeError`, `EnvelopeFormatError`, `EnvelopeAuthenticationError`, and `KeyNotFoundError`.

## `src/security/rbac.mjs`

Constants are `PERMISSIONS`, `GAME_PERMISSIONS` (`game:read`, `game:write`, and `game:trade`), `WILDCARD_PERMISSION`, `GENESIS_HASH`, `DEFAULT_SESSION_TTL_MS`, and `DEFAULT_AUDIT_CAPACITY`. `matchesKeyPattern()`/`keyMatchesPattern()` matches key-scoped grants. `hashPassword()`/`verifyPassword()` use scrypt-encoded password records; `generateEd25519KeyPair()` creates signing keys. `canonicalJSON()` provides deterministic hashing input. Password derivation accepts `cost`, `blockSize`, `parallelization`, `keyLength`, `maxmem`, and `salt`. Token options include `algorithm`, `issuer`, `ttlMs`/`expiresInMs`/`expiresAt`, `clock`/`now`, `secret`, `privateKey`/`publicKey`, and additional `claims`. Audit options include `capacity` and `sync`; user grants accept `keyPatterns`/`keyPrefixes`, `permissions`, and `enabled`. The RBAC facade also accepts `auditLog`, `tokenManager`, `tokenSecret`/`sessionSecret`, `tokenAlgorithm`, and `sessionTTLms`/`tokenTTLms`.

`SessionTokenManager` (alias `TokenManager`) issues and validates signed, revocable sessions through `issueToken()`/`createToken()`/`signToken()`, `verifyToken()`/`validateToken()`/`isTokenValid()`, `revokeToken()`/`revoke()`, `revokeSubject()`/`revokeAllForSubject()`, and `revokedCount`. `createTokenManager()` constructs one. `RBAC` (alias `RBACManager`, default) manages roles via `createRole()`/`addRole()`, `getRole()`, `deleteRole()`, and `roles`; users via `createUser()`/`addUser()`, `getUser()`, `users`, `assignRole()`, `revokeRole()`, `setUserEnabled()`, `changePassword()`, and `deleteUser()`. Authorization methods are `authorize()`/`hasPermission()`/`checkPermission()`/`can()`, `assertAuthorized()`, `verifyPassword()`, `authenticate()`/`login()`, `verifySession()`, `authorizeToken()`, `assertTokenAuthorized()`, `revokeToken()`, and `revokeUserTokens()`. `createRBAC()` constructs the facade.

`AuditLog` (alias `ImmutableAuditLog`) is a bounded hash chain with getters `size`/`length`, `sequence`, `latestHash`/`headHash`, `anchorHash`, `anchorSequence`, `entries`, and `lastEntry`; methods `append()`/`record()`, `toArray()`, `verify()`/`verifyIntegrity()`/`verifyOrThrow()`, and `toJSON()`. `hashAuditEntry()`, `verifyAuditChain()`, and `createAuditLog()` support independent verification. `AuditFileWriter` (alias `AuditLogFile`) adds static `open()`, `closed`, `verifyAuditFile()`, persistent `append()`, and `close()`. Failed appends truncate partial records before later writes; rollback failures poison subsequent appends, and close failures remain retryable. Opening and `verifyAuditFile()` stream records with incremental hash-chain verification, bounding memory to one record instead of the whole file. Errors are `SecurityError`, `AuthenticationError`, `AuthorizationError`, `TokenError`, and `AuditIntegrityError`.

## `src/rpc/protocol.mjs`

Wire constants are `RPC_MAGIC`/`MAGIC = 'AGRP'`, `RPC_VERSION`/`VERSION`/`PROTOCOL_VERSION = 1`, `FLAG_RESPONSE`, `FLAG_ERROR`, `FLAG_COMPRESSED`, `FLAG_CANCEL`, `SUPPORTED_FLAGS`, `OP_KV`, `OP_BATCH`, `OP_SCAN`, `OP_PING`, `OP_STATS`, `OP_AUTH`, `OPCODES`/`OP_CODES`, `LENGTH_SIZE = 4`, `FRAME_HEADER_SIZE`/`HEADER_SIZE = 20`, `CRC_SIZE = 4`, `MIN_FRAME_SIZE`, and `DEFAULT_MAX_FRAME_SIZE`.

`payloadBytes()` validates payload input. `encodeFrame(streamId|frame, opCode, payload, options)` applies `response`, `error`, `cancel`, and `compress` flags plus CRC32C; `maxFrameSize` and decoder `maxPayloadSize` bound allocations, and errors retain an optional `cause`. `decodeFrame()` requires exactly one complete frame. `FrameDecoder` (alias `RPCFrameDecoder`, default) incrementally decodes with `push()`/`feed()`/`write()`, `bufferedBytes`, and `reset()`; `createFrameDecoder()` constructs one. Errors are `RPCError`, `RPCProtocolError`, `RPCFrameSizeError`, and `RPCChecksumError`/`RPCCrcError`.

## `src/rpc/rpc-client.mjs`

`RPCClient` (alias `RpcClient`, default) is a pooled multiplexed client. Options include `host`, `port`, `poolSize`/`connections`, `requestTimeout`/`timeout`, `connectTimeout`, `retries`, `retryDelay`/`backoff`, `maxRetryDelay`, `failureThreshold`/`circuitThreshold`, `circuitResetTimeout`/`circuitReset`, `maxFrameSize`, `maxPayloadSize`, `socketHighWaterMark`, `compress`, `jitter`, `random`, and `authToken`/`token`. Getters are `closed`, `circuitState`, and `inFlight`.

`connect()` connects/authenticates; `request()`/`call()` sends raw operations with timeout/retry/compression and an `AbortSignal` supplied as `signal`; scans accept `startKey` and `endKey`; `authenticate()` changes the session token. KV methods are `get()`, `put()`/`set()`, `delete()`, `batch()`/`writeBatch()`, `scan()`, and `scanIterator()`; `ping()` and `stats()` provide diagnostics; `close()` rejects pending work and closes all sockets. `connectRPC()` opens a client and cleans up failed startup; `createRPCClient()` constructs without connecting. Errors are `RPCClientError`, `RPCConnectionError`, `RPCTimeoutError`/`RequestTimeoutError`, `RPCClientClosedError`, `RPCCircuitOpenError`/`CircuitBreakerOpenError`, and `RPCRemoteError` (exported alias `RPCServerError` in this module). Remote errors expose `remoteCode`, `streamId`, and `opCode`; retries apply to transport failures, not remote or timed-out requests.

## `src/rpc/rpc-server.mjs`

KV tags are `KV_GET`, `KV_PUT`, `KV_DELETE`, and `KV_OPERATIONS`. `resolveOpCode()` validates names/numbers. Payload codecs are `encodeSequence()`/`decodeSequence()`, `encodeKVRequest()`, `encodeBatchRequest()`, `encodeScanRequest()`, `encodeScanResponse()`/`decodeScanResponse()`, and `encodeErrorPayload()`/`decodeErrorPayload()`.

`RPCServer` (alias `RpcServer`, default) and `createRPCServer(store, options)` accept an LSM-compatible store plus `rbac`, `maxFrameSize`, `maxPayloadSize`, `maxInFlight`, `maxWriteBufferBytes = maxFrameSize`, `gracefulTimeout`, `idleTimeout = 60000` (`socketTimeout`), `frameTimeout = 30000`, `compressResponses`, `socketHighWaterMark`, and custom `handlers`. Scan results that cannot fit in one response frame fail with `RESPONSE_TOO_LARGE`; clients exceeding the output-buffer ceiling are disconnected. Idle and partial-frame deadlines close stale sockets; zero disables either deadline. Every request revalidates an established RBAC session. `registerHandler()`/`unregisterHandler()` manage opcodes; `listen(port, host)`, `address()`, `stats()`, and `close()` control the server. Close stops ingress, allows in-flight handlers up to `gracefulTimeout`, aborts remaining work, closes clients, and leaves the store open. `RPCServerError` and `RPCRequestError` carry wire-safe codes. Scan codecs accept `startKey`, `endKey`, `prefix`, `limit`, `reverse`, `inclusiveStart`, and `inclusiveEnd`.

## `src/ops/backup.mjs`

Constants are `BACKUP_FORMAT = 'aegis-db-backup'`, `BACKUP_VERSION = 1`, and `BACKUP_MANIFEST = 'backup-manifest.json'`. Full/incremental creation accepts positional or object forms with `store`/`lsm`, `tsdb`, `destination`, `parent`/`parentDir`/`previousBackup`/`baseBackup`/`base`, `backupDir` for restore selection, and optional `crypto`/`envelopeCrypto`/`encryption`/`key`/`keyId`. `createFullBackup()`/`backupFull()` flushes/checkpoints into staging, encrypts each payload optionally, seals manifest and payload SHA-256/CRC32C checksums, and atomically publishes a new/empty destination. `createIncrementalBackup()`/`backupIncremental()`/`archiveIncremental()` verifies its parent chain and records changed replacements, append-only WAL suffixes, and deletions.

`verifyBackup(directory, options)` validates the sealed manifest, stored bytes, decryption, and plaintext payloads; `{throwOnError:false}` returns a `{valid:false,error,issues}` report. `restoreBackup()`/`restore()` verifies and replays a full chain into staging, returning `{directory,lsmDir,tsdbDir,sequence,sequenceWatermarks,manifest,chain}`. `pruneBackups(directory, retainFull)`/`pruneRetention()` removes old full chains with all their incrementals and returns removed paths decorated with `removed` and `kept`.

`BackupManager` is the default stateful facade with `full()`, `incremental()`, `verify()`, `restore()`, and `prune()`; it remembers `lastBackup`. `BackupIntegrityError` has code `BACKUP_INTEGRITY_ERROR`, `issues`, and optional standard `cause`. Failed creation/restore removes `.backup-tmp` staging directories and never replaces a nonempty destination.

## `examples/game-backend/game-service.mjs`

`GameServiceError` exposes `code` and HTTP `status`. `GameService` is the default export; static/instance `open()` opens an `AegisEngine` with search/vector/geo disabled. Options include `directory`/`dataDir`/`path`, `now`, `maxTransactionAttempts`, `onlineTtlMs = 60000`, `syncOnWrite`, `lsm`, `tsdb`, and optional `rbac`; getters are `closed`, `onlinePlayers`, and `churnTotal`. Player creation accepts `id`, `name`, `gold`, `inventory`, and `score`; leaderboard options are `limit` and `offset`; telemetry queries accept `windowMs` and `end`. Trade options accept `idempotencyKey` (or `key`) and persist the normalized request fingerprint and original result atomically with both player saves. Social snapshots use the WAL-backed LSM mirror for reopen recovery.

Players: `getPlayer()`, `requirePlayer()`, `createPlayer()`, `listPlayers()`, `setScore()`, and `addScore()`. Atomic one-way trades use `trade()`/`transfer()`/`tradeItems()`; `swap()` exchanges both players' gold/items in one transaction. Idempotent replays preserve the original sequence and set `replayed:true`. Rankings use `leaderboard()`/`getLeaderboard()`. Social methods are `addFriend()`, `getFriends()`, `createGuild()`, `joinGuild()`/`addGuildMember()`, `getGuild()`/`guildLookup()`, and `requireGuild()`. Telemetry methods are `recordTelemetry()`, `connect()`, `heartbeat()`, `disconnect()`, `sweepExpiredOnline()`, and `getTelemetry()`/`telemetry()`. Presence uses `lastSeenMs` and the injectable clock, with automatic lazy TTL sweeps on telemetry/count reads. `flush()` drains queued social/telemetry work and flushes engines; `close()` waits for those queues before closing the engine, including social transactions queued in the same turn immediately before close, and allocates no presence timers. New public operations are rejected once close begins.

## `examples/game-backend/server.mjs`

`GameServer` wraps `GameService` with JSON HTTP routes documented in `examples/game-backend/README.md`. Options include `maxBodyBytes` and optional `auth`/`rbac`; auth accepts an `RBAC` instance or `{ rbac }` and enforces `game:read`, `game:write`, and `game:trade` bearer scopes. Trades and swaps accept `Idempotency-Key`; routes include `POST /api/trades/swap` and `POST /api/players/:id/heartbeat`. `listen(port = 3000, host = '127.0.0.1')`, `address()`, `url`, and `close()` manage ingress and connected sockets. `createGameServer(service, options)` constructs one. `startGameServer(options)` opens service and server and returns `{service,server,close}`; its close function stops HTTP before closing the service. A listen failure closes the newly opened service and releases its storage locks before rethrowing. Options include `directory`/`dataDir`, `service`, `server`, `auth`, `port`, and `host`. Process startup enables auth with `REQUIRE_AUTH=1`.

## `examples/game-backend/load-sim.mjs`

`runLoadSimulation(options)` runs the deterministic concurrent bot workload against a running server. Options are `baseUrl`, `players`, `rounds`, `seed`, and `timestamp`; environment equivalents are `GAME_URL`, `PLAYERS`, `ROUNDS`, and `SEED`. It verifies gold/item conservation, telemetry, churn, and rankings and returns a JSON-safe summary. The module has no default export.


## `src/security/tls.mjs`

TLS configuration helpers and local self-signed certificate generation backed by Node.js built-ins and OpenSSL (when generating certificates).

- `loadTlsOptions(tlsOptions)`: accepts `{ key, keyPath, cert, certPath, ca, caPath, passphrase, requestCert, rejectUnauthorized, minVersion }` and validates mutual exclusivity (`key`/`keyPath`, `cert`/`certPath`, `ca`/`caPath`), enforcing `TLSv1.2` or `TLSv1.3` (`TLSv1.2` default).
- `generateSelfSignedCert(directory, options)`: generates a local RSA-2048 X.509 certificate and private key (`server.cert.pem`, `server.key.pem`) with `localhost` / `127.0.0.1` SANs. Options: `commonName`, `days`, `overwrite`. Reuses existing files unless `overwrite: true`.

## Group commit and TLS options

- `LSMStore` options: `groupCommit` (boolean, default `true`; batches concurrent `syncOnWrite: true` writes into one WAL `fsync` without changing durability guarantees), `groupCommitMaxBatch` (positive safe integer, default `256`). Metrics exposed under `stats().writes`: `walFsyncs`, `groupCommits`, `groupCommitBatchedOps`.
- `HTTPServer` and `RESPServer` option: `tls` (passed to `loadTlsOptions()`, switching `HTTPServer` to `node:https` and `RESPServer` to `node:tls`).
