// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import RaftSimulator from './simulator.mjs';
import ConsistentHashRing, { UINT32_RANGE } from './consistent-hash.mjs';

/** @template T @param {T} value @returns {T} */
function copy(value) {
  return structuredClone(value);
}

/** @param {unknown} value @param {string} name @param {number} [minimum] */
function assertInteger(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new RangeError(`${name} must be a safe integer >= ${minimum}`);
}

/** @param {unknown} key */
function assertKey(key) {
  if (typeof key !== 'string' || key.length === 0) throw new TypeError('Keys must be non-empty strings');
}

export class TransactionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TransactionError';
    this.code = code;
    this.details = details;
  }
}

/** A deterministic, strictly monotonic timestamp oracle. */
export class TimestampOracle {
  constructor(start = 0) {
    assertInteger(start, 'start timestamp');
    this.current = start;
  }

  next() {
    if (this.current >= Number.MAX_SAFE_INTEGER) throw new RangeError('Timestamp oracle exhausted');
    this.current += 1;
    return this.current;
  }

  nextTimestamp() {
    return this.next();
  }

  get now() {
    return this.current;
  }

  advanceTo(timestamp) {
    assertInteger(timestamp, 'timestamp');
    if (timestamp < this.current) throw new RangeError('Cannot move the timestamp oracle backwards');
    this.current = timestamp;
    return this.current;
  }
}

export { TimestampOracle as TSO };

/**
 * Replicated Percolator state for one shard. Versions and write records are
 * retained so snapshot reads and lock recovery do not depend on coordinator state.
 */
export class MVCCStateMachine {
  constructor(options = {}) {
    /** @type {Map<string, { versions: Array<{ value: unknown, startTs: number, commitTs: number }>, writes: Map<number, object>, lock: object | null }>} */
    this.keys = new Map();
    if (options.snapshot !== undefined && options.snapshot !== null) this.restore(options.snapshot);
    if (options.values) {
      const entries = options.values instanceof Map ? options.values : Object.entries(options.values);
      for (const [key, value] of entries) this._install(key, value, 1, 1, 'put');
    }
  }

  _entry(key, create = false) {
    let entry = this.keys.get(key);
    if (!entry && create) {
      entry = { versions: [], writes: new Map(), lock: null };
      this.keys.set(key, entry);
    }
    return entry;
  }

  _install(key, value, startTs, commitTs, mutationType) {
    const entry = this._entry(key, true);
    if (![...entry.writes.values()].some((write) => write.type === 'commit' && write.commitTs === commitTs)) {
      entry.versions.push({ value: copy(value), startTs, commitTs });
      entry.versions.sort((a, b) => a.commitTs - b.commitTs);
    }
    entry.writes.set(startTs, {
      type: 'commit', mutationType, startTs, commitTs, primaryKey: key, txnId: `direct-${commitTs}`,
    });
  }

  get(key, snapshotTs = Number.MAX_SAFE_INTEGER) {
    const entry = this._entry(key);
    if (!entry) return null;
    let visible = null;
    for (const version of entry.versions) {
      if (version.commitTs > snapshotTs) break;
      visible = version;
    }
    return visible ? copy(visible.value) : null;
  }

  getLock(key) {
    return copy(this._entry(key)?.lock ?? null);
  }

  getWrite(key, startTs) {
    return copy(this._entry(key)?.writes.get(startTs) ?? null);
  }

  getLocks() {
    const locks = [];
    for (const [key, entry] of this.keys) if (entry.lock) locks.push({ key, ...copy(entry.lock) });
    return locks.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  }

  _prewrite(key, arg) {
    const entry = this._entry(key, true);
    if (entry.lock) {
      if (entry.lock.txnId === arg.txnId && entry.lock.startTs === arg.startTs) {
        return { ok: true, result: { prewritten: true, key, primary: entry.lock.primary } };
      }
      return { ok: false, result: { error: 'LOCK_CONFLICT', key, lock: copy(entry.lock) } };
    }
    for (const write of entry.writes.values()) {
      if (write.type === 'commit' && write.commitTs > arg.startTs) {
        return { ok: false, result: { error: 'WRITE_CONFLICT', key, write: copy(write) } };
      }
    }
    entry.lock = {
      txnId: arg.txnId,
      startTs: arg.startTs,
      primaryKey: arg.primaryKey,
      primary: arg.primary,
      mutation: copy(arg.mutation),
    };
    return { ok: true, result: { prewritten: true, key, primary: arg.primary } };
  }

  _commit(key, arg) {
    const entry = this._entry(key, true);
    const existing = entry.writes.get(arg.startTs);
    if (existing?.type === 'commit') {
      return { ok: true, result: { committed: true, key, commitTs: existing.commitTs, idempotent: true } };
    }
    if (existing?.type === 'rollback') return { ok: false, result: { error: 'TRANSACTION_ABORTED', key } };
    const lock = entry.lock;
    if (!lock || lock.txnId !== arg.txnId || lock.startTs !== arg.startTs) {
      return { ok: false, result: { error: 'LOCK_MISSING', key } };
    }
    entry.versions = entry.versions.filter((version) => version.startTs !== arg.startTs);
    entry.versions.push({
      value: lock.mutation.type === 'delete' ? null : copy(lock.mutation.value),
      startTs: arg.startTs,
      commitTs: arg.commitTs,
    });
    entry.versions.sort((a, b) => a.commitTs - b.commitTs);
    entry.writes.set(arg.startTs, {
      type: 'commit',
      mutationType: lock.mutation.type,
      startTs: arg.startTs,
      commitTs: arg.commitTs,
      primaryKey: lock.primaryKey,
      txnId: arg.txnId,
    });
    entry.lock = null;
    return { ok: true, result: { committed: true, key, commitTs: arg.commitTs, idempotent: false } };
  }

  _rollback(key, arg) {
    const entry = this._entry(key, true);
    const existing = entry.writes.get(arg.startTs);
    if (existing?.type === 'commit') {
      return { ok: true, result: { status: 'COMMITTED', rolledBack: false, key, commitTs: existing.commitTs } };
    }
    if (entry.lock?.txnId === arg.txnId && entry.lock?.startTs === arg.startTs) entry.lock = null;
    entry.writes.set(arg.startTs, {
      type: 'rollback', startTs: arg.startTs, commitTs: null, primaryKey: arg.primaryKey, txnId: arg.txnId,
    });
    return { ok: true, result: { status: 'ABORTED', rolledBack: true, key } };
  }

  apply(command) {
    const key = command.key;
    const arg = command.arg ?? {};
    switch (command.type) {
      case 'put': {
        const commitTs = arg.commitTs;
        const startTs = arg.startTs ?? commitTs;
        this._install(key, arg.value, startTs, commitTs, 'put');
        return { ok: true, result: copy(arg.value) };
      }
      case 'delete': {
        const commitTs = arg.commitTs;
        const startTs = arg.startTs ?? commitTs;
        this._install(key, null, startTs, commitTs, 'delete');
        return { ok: true, result: true };
      }
      case 'get': return { ok: true, result: this.get(key, arg.snapshotTs) };
      case 'prewrite': return this._prewrite(key, arg);
      case 'commit': return this._commit(key, arg);
      case 'rollback': return this._rollback(key, arg);
      default: return { ok: false, result: { error: `Unknown operation: ${command.type}` } };
    }
  }

  execute(command) {
    return this.apply(command);
  }

  snapshot() {
    return {
      keys: [...this.keys.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, entry]) => [key, {
        versions: copy(entry.versions),
        writes: [...entry.writes.entries()].sort(([a], [b]) => a - b).map(([startTs, write]) => [startTs, copy(write)]),
        lock: copy(entry.lock),
      }]),
    };
  }

  restore(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.keys)) throw new TypeError('Invalid MVCC snapshot');
    this.keys = new Map(snapshot.keys.map(([key, entry]) => [key, {
      versions: copy(entry.versions),
      writes: new Map(entry.writes.map(([startTs, write]) => [startTs, copy(write)])),
      lock: copy(entry.lock),
    }]));
    return this;
  }

  getState(snapshotTs = Number.MAX_SAFE_INTEGER) {
    const values = {};
    for (const key of [...this.keys.keys()].sort()) {
      const value = this.get(key, snapshotTs);
      if (value !== null) {
        Object.defineProperty(values, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    return values;
  }
}

/** One independent Raft group and its replicated MVCC state machines. */
export class MultiRaftShard {
  constructor(cluster, id, start, end, nodeIds, simulatorOptions, snapshot = null) {
    this.id = id;
    this.start = start;
    this.end = end;
    this.nodeIds = [...nodeIds];
    this.cluster = cluster;
    this.simulator = new RaftSimulator({
      ...simulatorOptions,
      nodeIds: this.nodeIds,
      seed: simulatorOptions.seed + cluster.ring.hash(`shard-seed:${id}`),
    });
    for (const nodeId of this.nodeIds) {
      this.simulator.stateMachines.set(nodeId, new MVCCStateMachine(snapshot ? { snapshot: copy(snapshot) } : {}));
    }
  }

  containsHash(hash) {
    return hash >= this.start && hash < this.end;
  }

  getLeader() {
    return this.simulator.getLeader();
  }

  waitForLeader(options = {}) {
    return this.simulator.waitForLeader(options);
  }

  store(nodeId) {
    return this.simulator.stateMachines.get(nodeId);
  }

  canonicalStore() {
    return this.store(this.waitForLeader().id);
  }

  submit(operation, options = {}) {
    const maxRetries = options.maxRetries ?? this.nodeIds.length * 2 + 2;
    assertInteger(maxRetries, 'maxRetries', 1);
    let preferredNodeId = options.nodeId ?? options.preferredNodeId;
    let lastRecord = null;
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      let node = preferredNodeId === undefined ? this.getLeader() : this.simulator.nodes.get(preferredNodeId);
      if (!node || !this.simulator.running.has(node.id)) {
        node = this.waitForLeader({ timeoutMs: options.leaderTimeoutMs ?? 5000 });
      }
      const opId = this.simulator.propose(node.id, {
        clientId: options.clientId ?? 'multi-raft',
        type: operation.type,
        key: operation.key,
        arg: copy(operation.arg),
      });
      const record = this.simulator.waitForCommit(opId, { timeoutMs: options.timeoutMs ?? 5000 });
      lastRecord = record;
      if (record.ok || record.result?.error === undefined) return record;
      if (!['NOT_LEADER', 'NODE_DOWN'].includes(record.result.error)) return record;
      preferredNodeId = record.result.leaderId ?? undefined;
    }
    return lastRecord;
  }

  quiesce(timeoutMs = 10000) {
    const leader = this.waitForLeader();
    const target = leader.lastApplied;
    const deadline = this.simulator.time + timeoutMs;
    while (true) {
      const applied = this.nodeIds.every((nodeId) => this.simulator.running.has(nodeId)
        && this.store(nodeId) && this.simulator.nodes.get(nodeId).lastApplied >= target);
      if (applied) return;
      if (this.simulator.time >= deadline) throw new RangeError(`Shard ${this.id} did not quiesce`);
      this.simulator.step();
    }
  }
}

/** An explicit Percolator transaction, suitable for deterministic interleavings. */
export class PercolatorTransaction {
  constructor(cluster, options = {}) {
    this.cluster = cluster;
    this.startTs = options.startTs ?? cluster.tso.next();
    assertInteger(this.startTs, 'startTs', 1);
    this.primaryKey = options.primaryKey ?? null;
    if (this.primaryKey !== null) assertKey(this.primaryKey);
    this.id = options.id ?? `txn-${this.startTs}-${cluster.nextTransactionId++}`;
    this.txnId = this.id;
    this.state = 'active';
    this.commitTs = null;
    this.mutations = new Map();
    this.reads = new Map();
    this.prewrittenKeys = [];
    cluster.transactions.set(this.id, this);
  }

  get(key) {
    assertKey(key);
    if (!['active', 'prewritten'].includes(this.state)) throw new TransactionError('INVALID_STATE', `Cannot read in ${this.state} state`);
    if (this.mutations.has(key)) {
      const mutation = this.mutations.get(key);
      return mutation.type === 'delete' ? null : copy(mutation.value);
    }
    const value = this.cluster.get(key, { snapshotTs: this.startTs });
    this.reads.set(key, copy(value));
    return value;
  }

  set(key, value) {
    assertKey(key);
    if (this.state !== 'active') throw new TransactionError('INVALID_STATE', `Cannot mutate in ${this.state} state`);
    if (this.primaryKey === null) this.primaryKey = key;
    this.mutations.set(key, { type: 'put', value: copy(value) });
    return this;
  }

  put(key, value) {
    return this.set(key, value);
  }

  delete(key) {
    assertKey(key);
    if (this.state !== 'active') throw new TransactionError('INVALID_STATE', `Cannot mutate in ${this.state} state`);
    if (this.primaryKey === null) this.primaryKey = key;
    this.mutations.set(key, { type: 'delete' });
    return this;
  }

  prewrite() {
    return this.cluster._prewrite(this);
  }

  commitPrimary() {
    return this.cluster._commitPrimary(this);
  }

  commitSecondaries() {
    return this.cluster._commitSecondaries(this);
  }

  commit(options = {}) {
    return this.cluster.commitTransaction(this, options);
  }

  rollback() {
    return this.cluster.rollbackTransaction(this);
  }
}

/** Multiple independent Raft groups, deterministic routing, and Percolator 2PC. */
export class MultiRaftCluster {
  constructor(options = {}) {
    this.replicationFactor = options.replicationFactor ?? 3;
    assertInteger(this.replicationFactor, 'replicationFactor', 1);
    const shardCount = options.shardCount ?? 4;
    assertInteger(shardCount, 'shardCount', 1);
    const nodeCount = options.nodeCount ?? Math.max(12, this.replicationFactor);
    assertInteger(nodeCount, 'nodeCount', 1);
    const nodeIds = options.nodeIds ?? Array.from({ length: nodeCount }, (_, index) => `n${index + 1}`);
    if (!Array.isArray(nodeIds) || nodeIds.length === 0) throw new RangeError('nodeIds must be non-empty');
    this.ring = options.ring ?? new ConsistentHashRing(nodeIds, {
      replicas: options.replicas ?? 64,
      hash: options.hash ?? 'murmur3',
    });
    this.tso = options.tso ?? new TimestampOracle();
    this.timestampOracle = this.tso;
    /** @type {Map<string, MultiRaftShard>} */
    this.shards = new Map();
    /** @type {Map<string, PercolatorTransaction>} */
    this.transactions = new Map();
    this.nextTransactionId = 1;
    this.pendingSecondaryCommits = [];
    this.simulatorOptions = {
      seed: options.seed ?? 1,
      minLatencyMs: 1,
      maxLatencyMs: 2,
      electionTimeoutMs: [30, 60],
      heartbeatIntervalMs: 10,
      ...options.simulatorOptions,
    };

    const definitions = options.shards ?? Array.from({ length: shardCount }, (_, index) => ({
      id: `shard-${index}`,
      start: Math.floor(index * UINT32_RANGE / shardCount),
      end: Math.floor((index + 1) * UINT32_RANGE / shardCount),
    }));
    if (!Array.isArray(definitions) || definitions.length === 0) throw new RangeError('At least one shard is required');
    for (const definition of definitions) {
      this._createShard(definition.id, definition.start, definition.end);
    }
    const values = options.values instanceof Map ? options.values : Object.entries(options.values ?? {});
    for (const [key, value] of values) this.put(key, value);
  }

  _createShard(id, start, end, snapshot = null, nodeIds = null) {
    if (typeof id !== 'string' || id.length === 0) throw new TypeError('Shard ids must be non-empty strings');
    if (this.shards.has(id)) throw new RangeError(`Duplicate shard id: ${id}`);
    assertInteger(start, 'shard start');
    assertInteger(end, 'shard end');
    if (start >= end || end > UINT32_RANGE) throw new RangeError('Shard ranges must be non-empty and within the 32-bit hash space');
    const preference = nodeIds ?? this.ring.getPreferenceList(`shard:${id}`, this.replicationFactor);
    if (preference.length === 0) throw new RangeError('A shard requires at least one physical node');
    const shard = new MultiRaftShard(this, id, start, end, preference, this.simulatorOptions, snapshot);
    this.shards.set(id, shard);
    return shard;
  }

  route(key) {
    assertKey(key);
    const hash = this.ring.hash(key);
    for (const shard of this.shards.values()) if (shard.containsHash(hash)) return shard;
    throw new RangeError(`No shard owns hash ${hash} for key ${key}`);
  }

  shardForKey(key) {
    return this.route(key);
  }

  getShard(key) {
    return this.route(key);
  }

  getShardId(key) {
    return this.route(key).id;
  }

  _shard(shardOrKey) {
    if (shardOrKey instanceof MultiRaftShard) return shardOrKey;
    if (this.shards.has(shardOrKey)) return this.shards.get(shardOrKey);
    return this.route(shardOrKey);
  }

  getLeader(shardOrKey) {
    return this._shard(shardOrKey).getLeader();
  }

  waitForLeader(shardOrKey, options = {}) {
    return this._shard(shardOrKey).waitForLeader(options);
  }

  leaderFor(shardOrKey) {
    return this.getLeader(shardOrKey);
  }

  propose(key, operation, options = {}) {
    return this.route(key).submit({ ...operation, key }, options);
  }

  _result(record) {
    if (!record?.ok) {
      const code = record?.result?.error ?? 'RAFT_ERROR';
      throw new TransactionError(code, `Raft operation failed: ${code}`, record?.result ?? {});
    }
    return copy(record.result);
  }

  put(key, value, options = {}) {
    const commitTs = this.tso.next();
    return this._result(this.propose(key, { type: 'put', arg: { value, startTs: commitTs, commitTs } }, options));
  }

  set(key, value, options = {}) {
    return this.put(key, value, options);
  }

  get(key, options = {}) {
    return this._result(this.propose(key, { type: 'get', arg: { snapshotTs: options.snapshotTs } }, options));
  }

  read(key, options = {}) {
    return this.get(key, options);
  }

  delete(key, options = {}) {
    const commitTs = this.tso.next();
    return this._result(this.propose(key, { type: 'delete', arg: { startTs: commitTs, commitTs } }, options));
  }

  beginTransaction(options = {}) {
    return new PercolatorTransaction(this, options);
  }

  begin(options = {}) {
    return this.beginTransaction(options);
  }

  _prewrite(transaction) {
    if (transaction.state === 'prewritten') return { ok: true, status: 'PREWRITTEN', startTs: transaction.startTs };
    if (transaction.state !== 'active') return { ok: false, status: transaction.state, error: 'INVALID_STATE' };
    const keys = [...transaction.mutations.keys()];
    if (transaction.primaryKey === null && keys.length > 0) transaction.primaryKey = keys.sort()[0];
    if (transaction.primaryKey !== null && !transaction.mutations.has(transaction.primaryKey)) {
      return { ok: false, status: 'ABORTED', error: 'PRIMARY_NOT_MUTATED' };
    }
    keys.sort((a, b) => (a === transaction.primaryKey ? -1 : b === transaction.primaryKey ? 1 : a < b ? -1 : a > b ? 1 : 0));
    transaction.prewrittenKeys = [];
    for (const key of keys) {
      const mutation = transaction.mutations.get(key);
      const record = this.propose(key, {
        type: 'prewrite',
        arg: {
          txnId: transaction.id,
          startTs: transaction.startTs,
          primaryKey: transaction.primaryKey,
          primary: key === transaction.primaryKey,
          mutation,
        },
      });
      if (!record.ok) {
        const failure = { ok: false, committed: false, status: 'ABORTED', error: record.result.error, key, details: copy(record.result) };
        this._rollbackKeys(transaction, keys);
        transaction.state = 'aborted';
        return failure;
      }
      transaction.prewrittenKeys.push(key);
    }
    transaction.state = 'prewritten';
    return { ok: true, status: 'PREWRITTEN', startTs: transaction.startTs, primaryKey: transaction.primaryKey, keys };
  }

  _rollbackKeys(transaction, keys = [...transaction.mutations.keys()]) {
    const outcomes = [];
    for (const key of keys) {
      const record = this.propose(key, {
        type: 'rollback',
        arg: {
          txnId: transaction.id,
          startTs: transaction.startTs,
          primaryKey: transaction.primaryKey ?? key,
        },
      });
      outcomes.push(record);
    }
    return outcomes;
  }

  _commitPrimary(transaction) {
    if (transaction.state === 'committed') return { ok: true, status: 'COMMITTED', commitTs: transaction.commitTs };
    if (transaction.state !== 'prewritten') return { ok: false, status: transaction.state, error: 'INVALID_STATE' };
    if (transaction.primaryKey === null) {
      transaction.commitTs = this.tso.next();
      transaction.state = 'committed';
      return { ok: true, status: 'COMMITTED', commitTs: transaction.commitTs, readOnly: true };
    }
    const commitTs = this.tso.next();
    const record = this.propose(transaction.primaryKey, {
      type: 'commit',
      arg: { txnId: transaction.id, startTs: transaction.startTs, commitTs },
    });
    if (!record.ok) return { ok: false, status: 'PREWRITTEN', error: record.result.error, details: copy(record.result) };
    transaction.commitTs = record.result.commitTs;
    transaction.state = 'committed';
    return { ok: true, status: 'COMMITTED', commitTs: transaction.commitTs, primaryKey: transaction.primaryKey };
  }

  _commitSecondaries(transaction) {
    if (transaction.state !== 'committed' || transaction.commitTs === null) {
      return { ok: false, status: transaction.state, error: 'PRIMARY_NOT_COMMITTED' };
    }
    for (const key of transaction.mutations.keys()) {
      if (key === transaction.primaryKey) continue;
      const record = this.propose(key, {
        type: 'commit',
        arg: { txnId: transaction.id, startTs: transaction.startTs, commitTs: transaction.commitTs },
      });
      if (!record.ok) return { ok: false, status: 'COMMITTED', error: record.result.error, key, details: copy(record.result) };
    }
    this.pendingSecondaryCommits = this.pendingSecondaryCommits.filter((job) => job.transaction !== transaction);
    return { ok: true, committed: true, status: 'COMMITTED', commitTs: transaction.commitTs };
  }

  commitTransaction(transaction, options = {}) {
    if (!(transaction instanceof PercolatorTransaction) || transaction.cluster !== this) {
      throw new TypeError('Transaction must belong to this cluster');
    }
    const prewrite = this._prewrite(transaction);
    if (!prewrite.ok) return prewrite;
    if (options.crashBeforePrimaryCommit) {
      transaction.state = 'crashed';
      return { ok: false, committed: false, crashed: true, status: 'CRASHED_BEFORE_PRIMARY_COMMIT', startTs: transaction.startTs, primaryKey: transaction.primaryKey };
    }
    const primary = this._commitPrimary(transaction);
    if (!primary.ok) return primary;
    if (options.crashAfterPrimaryCommit) {
      return { ok: true, committed: true, crashed: true, status: 'COMMITTED', startTs: transaction.startTs, commitTs: transaction.commitTs, primaryKey: transaction.primaryKey };
    }
    if (options.asyncSecondaryCommit || options.asyncSecondaries) {
      this.pendingSecondaryCommits.push({ transaction });
      return { ok: true, committed: true, async: true, status: 'COMMITTED', startTs: transaction.startTs, commitTs: transaction.commitTs, primaryKey: transaction.primaryKey };
    }
    const secondary = this._commitSecondaries(transaction);
    if (!secondary.ok) return secondary;
    return { ok: true, committed: true, status: 'COMMITTED', startTs: transaction.startTs, commitTs: transaction.commitTs, primaryKey: transaction.primaryKey };
  }

  rollbackTransaction(transaction) {
    if (transaction.state === 'committed') return { ok: false, status: 'COMMITTED', error: 'ALREADY_COMMITTED' };
    if (transaction.state === 'aborted') return { ok: true, status: 'ABORTED', idempotent: true };
    this._rollbackKeys(transaction);
    transaction.state = 'aborted';
    return { ok: true, committed: false, status: 'ABORTED', startTs: transaction.startTs };
  }

  executeTransaction(mutations, options = {}) {
    if (typeof mutations === 'function') {
      const transaction = this.beginTransaction(options);
      mutations(transaction);
      return transaction.commit(options);
    }
    if (mutations instanceof PercolatorTransaction) return mutations.commit(options);
    const transaction = this.beginTransaction(options);
    if (mutations instanceof Map) {
      for (const [key, value] of mutations) transaction.set(key, value);
    } else if (Array.isArray(mutations)) {
      for (const mutation of mutations) {
        if (mutation.type === 'delete') transaction.delete(mutation.key);
        else transaction.set(mutation.key, mutation.value);
      }
    } else if (mutations && typeof mutations === 'object') {
      for (const key of Object.keys(mutations).sort()) transaction.set(key, mutations[key]);
    } else {
      throw new TypeError('Mutations must be a callback, transaction, Map, array, or object');
    }
    return transaction.commit(options);
  }

  transaction(mutations, options = {}) {
    return this.executeTransaction(mutations, options);
  }

  transfer(fromKey, toKey, amount, options = {}) {
    assertKey(fromKey);
    assertKey(toKey);
    if (fromKey === toKey) throw new RangeError('Transfer accounts must differ');
    if (typeof amount !== 'number' || !Number.isFinite(amount)) throw new TypeError('Transfer amount must be finite');
    const transaction = this.beginTransaction({ primaryKey: fromKey, ...options });
    const from = transaction.get(fromKey);
    const to = transaction.get(toKey);
    if (typeof from !== 'number' || typeof to !== 'number' || from < amount) {
      transaction.rollback();
      return { ok: false, committed: false, status: 'ABORTED', error: 'INSUFFICIENT_FUNDS', startTs: transaction.startTs };
    }
    transaction.set(fromKey, from - amount);
    transaction.set(toKey, to + amount);
    return transaction.commit(options);
  }

  flushSecondaryCommits() {
    const jobs = this.pendingSecondaryCommits.splice(0);
    const results = [];
    for (const job of jobs) results.push(this._commitSecondaries(job.transaction));
    return results;
  }

  runPendingCommits() {
    return this.flushSecondaryCommits();
  }

  getLock(key) {
    return this.route(key).canonicalStore().getLock(key);
  }

  getWriteRecord(key, startTs) {
    return this.route(key).canonicalStore().getWrite(key, startTs);
  }

  _matchingLocks(primaryKey, startTs) {
    const locks = [];
    for (const shard of this.shards.values()) {
      for (const lock of shard.canonicalStore().getLocks()) {
        if (lock.primaryKey === primaryKey && lock.startTs === startTs) locks.push(lock);
      }
    }
    return locks;
  }

  recoverTransaction(primaryKey, startTs) {
    assertKey(primaryKey);
    assertInteger(startTs, 'startTs', 1);
    const primaryWrite = this.getWriteRecord(primaryKey, startTs);
    const locks = this._matchingLocks(primaryKey, startTs);
    if (primaryWrite?.type === 'commit') {
      for (const lock of locks) {
        this._result(this.propose(lock.key, {
          type: 'commit',
          arg: { txnId: lock.txnId, startTs, commitTs: primaryWrite.commitTs },
        }));
      }
      return { ok: true, status: 'ROLLED_FORWARD', committed: true, commitTs: primaryWrite.commitTs, resolved: locks.map((lock) => lock.key) };
    }
    for (const lock of locks) {
      this._result(this.propose(lock.key, {
        type: 'rollback',
        arg: { txnId: lock.txnId, startTs, primaryKey },
      }));
    }
    if (locks.length === 0) {
      const transaction = { id: `recovery-${startTs}`, startTs, primaryKey };
      this._rollbackKeys(transaction, [primaryKey]);
    }
    return { ok: true, status: 'ROLLED_BACK', committed: false, resolved: locks.map((lock) => lock.key) };
  }

  resolveOrphanLock(key) {
    const lock = this.getLock(key);
    if (!lock) return { ok: true, status: 'NO_LOCK' };
    return this.recoverTransaction(lock.primaryKey, lock.startTs);
  }

  resolveLock(key) {
    return this.resolveOrphanLock(key);
  }

  crashNode(shardId, nodeId) {
    return this.shards.get(shardId).simulator.crashNode(nodeId);
  }

  restartNode(shardId, nodeId) {
    return this.shards.get(shardId).simulator.restartNode(nodeId);
  }

  step() {
    let events = 0;
    for (const shard of this.shards.values()) if (shard.simulator.step()) events += 1;
    return events;
  }

  runFor(durationMs) {
    let events = 0;
    for (const shard of this.shards.values()) events += shard.simulator.runFor(durationMs);
    return events;
  }

  healAll() {
    for (const shard of this.shards.values()) shard.simulator.healAll();
  }

  splitShard(shardId, splitKey = undefined, options = {}) {
    const shard = this.shards.get(shardId);
    if (!shard) throw new RangeError(`Unknown shard: ${shardId}`);
    const splitPoint = splitKey === undefined
      ? Math.floor((shard.start + shard.end) / 2)
      : typeof splitKey === 'number' ? splitKey : this.ring.hash(splitKey);
    assertInteger(splitPoint, 'splitPoint', 1);
    if (splitPoint <= shard.start || splitPoint >= shard.end) throw new RangeError('Split point must lie strictly inside the shard range');
    shard.quiesce();
    const snapshot = shard.canonicalStore().snapshot();
    const left = { keys: [] };
    const right = { keys: [] };
    for (const [key, entry] of snapshot.keys) {
      (this.ring.hash(key) < splitPoint ? left : right).keys.push([key, entry]);
    }
    let newShardId = options.newShardId ?? `${shardId}-right`;
    let suffix = 1;
    while (this.shards.has(newShardId)) newShardId = `${shardId}-right-${suffix++}`;
    const rightShard = this._createShard(newShardId, splitPoint, shard.end, right, options.nodeIds);
    shard.end = splitPoint;
    for (const nodeId of shard.nodeIds) shard.simulator.stateMachines.set(nodeId, new MVCCStateMachine({ snapshot: copy(left) }));
    return {
      leftShardId: shard.id,
      rightShardId: rightShard.id,
      splitPoint,
      transferredKeys: right.keys.length,
      leftKeys: left.keys.length,
    };
  }

  split(shardId, splitKey = undefined, options = {}) {
    return this.splitShard(shardId, splitKey, options);
  }

  rebalanceShard(shardId, nodeIds = undefined) {
    const shard = this.shards.get(shardId);
    if (!shard) throw new RangeError(`Unknown shard: ${shardId}`);
    shard.quiesce();
    const snapshot = shard.canonicalStore().snapshot();
    const preference = nodeIds ?? this.ring.getPreferenceList(`shard:${shardId}`, this.replicationFactor);
    const replacement = new MultiRaftShard(this, shardId, shard.start, shard.end, preference, this.simulatorOptions, snapshot);
    this.shards.set(shardId, replacement);
    return replacement;
  }

  entries() {
    const entries = new Map();
    for (const shard of this.shards.values()) {
      for (const [key, value] of Object.entries(shard.canonicalStore().getState())) entries.set(key, value);
    }
    return [...entries.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  }

  getAll() {
    return Object.fromEntries(this.entries());
  }

  getState() {
    return {
      timestamp: this.tso.now,
      nodes: this.ring.nodes,
      shards: [...this.shards.values()].map((shard) => ({
        id: shard.id,
        start: shard.start,
        end: shard.end,
        nodeIds: [...shard.nodeIds],
        leaderId: shard.getLeader()?.id ?? null,
        values: shard.getLeader() ? shard.store(shard.getLeader().id).getState() : {},
        locks: shard.getLeader() ? shard.store(shard.getLeader().id).getLocks() : [],
      })),
      transactions: [...this.transactions.values()].map((transaction) => ({
        id: transaction.id,
        startTs: transaction.startTs,
        commitTs: transaction.commitTs,
        primaryKey: transaction.primaryKey,
        state: transaction.state,
      })),
      pendingSecondaryCommits: this.pendingSecondaryCommits.length,
    };
  }
}

export default MultiRaftCluster;
