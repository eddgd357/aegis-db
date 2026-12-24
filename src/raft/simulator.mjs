// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { isDeepStrictEqual } from 'node:util';

import RaftNode, { EntryType, LEADER } from './raft.mjs';

/**
 * @typedef {string | number} NodeId
 * @typedef {{ from: NodeId, to: NodeId, type: string, payload: Record<string, unknown> }} Message
 * @typedef {{ opId: number, clientId: string, type: string, key: string, arg: unknown, invokeTime: number, completeTime: number | null, result: unknown, ok: boolean }} ClientHistoryEntry
 * @typedef {{ time: number, sequence: number, type: string, [key: string]: unknown }} SimulationEvent
 */

/** @template T @param {T} value @returns {T} */
function copy(value) {
  return structuredClone(value);
}

/** @param {unknown} value @param {string} name @param {number} [minimum] */
function assertInteger(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be a safe integer >= ${minimum}`);
  }
}

/** @param {unknown} value @param {string} name */
function assertProbability(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${name} must be between 0 and 1`);
  }
}

/** @param {unknown} value @returns {string} */
export function stableStringify(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : JSON.stringify(String(value));
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'bigint') return JSON.stringify(`${value}n`);
  if (typeof value === 'symbol' || typeof value === 'function') return JSON.stringify(String(value));
  if (value instanceof Uint8Array) return `{"type":"Uint8Array","data":[${value.join(',')}]}`;
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (value instanceof Map) {
    const entries = [...value.entries()].map(([key, item]) => [stableStringify(key), stableStringify(item)]);
    entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return `{"$map":[${entries.map(([key, item]) => `[${key},${item}]`).join(',')}]}`;
  }
  if (value instanceof Set) {
    const items = [...value].map((item) => stableStringify(item)).sort();
    return `{"$set":[${items.join(',')}]}`;
  }
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  const object = /** @type {Record<string, unknown>} */ (value);
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`).join(',')}}`;
}

/** @param {Map<NodeId, RaftNode>} nodes @param {Set<NodeId>} running @param {Set<NodeId>|null} [eligible=null] */
function selectLeader(nodes, running, eligible = null) {
  let selected = null;
  let selectedKey = null;
  for (const node of nodes.values()) {
    if (!running.has(node.id) || node.role !== LEADER || (eligible !== null && !eligible.has(node.id))) continue;
    if (selected === null) {
      selected = node;
      selectedKey = stableStringify(node.id);
      continue;
    }
    if (node.currentTerm < selected.currentTerm) continue;
    let candidateKey = null;
    if (node.currentTerm > selected.currentTerm
      || (candidateKey = stableStringify(node.id)).localeCompare(selectedKey) < 0) {
      selected = node;
      selectedKey = candidateKey ?? stableStringify(node.id);
    }
  }
  return selected;
}

/** A deterministic Mulberry32 pseudo-random number generator. */
export class Mulberry32 {
  /** @param {number} [seed] */
  constructor(seed = 1) {
    if (!Number.isSafeInteger(seed)) throw new TypeError('PRNG seed must be a safe integer');
    this._state = seed >>> 0;
  }

  get state() {
    return this._state;
  }

  set state(value) {
    if (!Number.isSafeInteger(value)) throw new TypeError('PRNG state must be a safe integer');
    this._state = value >>> 0;
  }

  /** @returns {number} A uniformly distributed unsigned 32-bit integer. */
  nextUint32() {
    this._state = (this._state + 0x6d2b79f5) >>> 0;
    let value = this._state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return (value ^ (value >>> 14)) >>> 0;
  }

  /** @returns {number} A value in [0, 1). */
  next() {
    return this.nextUint32() / 0x100000000;
  }

  nextFloat() {
    return this.next();
  }

  /**
   * @param {number} minInclusive
   * @param {number} [maxExclusive]
   * @returns {number}
   */
  int(minInclusive, maxExclusive) {
    if (maxExclusive === undefined) {
      maxExclusive = minInclusive;
      minInclusive = 0;
    }
    assertInteger(minInclusive, 'minInclusive');
    assertInteger(maxExclusive, 'maxExclusive', 1);
    if (maxExclusive <= minInclusive) throw new RangeError('maxExclusive must be greater than minInclusive');
    return minInclusive + Math.floor(this.next() * (maxExclusive - minInclusive));
  }

  /** @param {number} minimum @param {number} maximum @returns {number} An integer in the inclusive range. */
  range(minimum, maximum) {
    return this.int(minimum, maximum + 1);
  }

  /** @param {number} probability */
  chance(probability) {
    assertProbability(probability, 'probability');
    return this.next() < probability;
  }

  /** @template T @param {T[]} values @returns {T} */
  pick(values) {
    if (!Array.isArray(values) || values.length === 0) throw new RangeError('Cannot pick from an empty array');
    return values[this.int(values.length)];
  }

  clone() {
    return new Mulberry32(this._state);
  }
}

/** @template T */
export class MinHeap {
  /** @param {(a: T, b: T) => number} [compare] */
  constructor(compare = (a, b) => a < b ? -1 : a > b ? 1 : 0) {
    this.compare = compare;
    /** @type {T[]} */
    this.items = [];
  }

  get size() {
    return this.items.length;
  }

  get length() {
    return this.items.length;
  }

  /** @param {T} value */
  push(value) {
    const items = this.items;
    items.push(value);
    let index = items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.compare(items[parent], value) <= 0) break;
      items[index] = items[parent];
      index = parent;
    }
    items[index] = value;
    return this;
  }

  /** @returns {T | undefined} */
  peek() {
    return this.items[0];
  }

  /** @returns {T | undefined} */
  pop() {
    const items = this.items;
    if (items.length === 0) return undefined;
    const first = items[0];
    const last = items.pop();
    if (items.length > 0) {
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        if (left >= items.length) break;
        const right = left + 1;
        let child = left;
        if (right < items.length && this.compare(items[right], items[left]) < 0) child = right;
        if (this.compare(items[child], last) >= 0) break;
        items[index] = items[child];
        index = child;
      }
      items[index] = last;
    }
    return first;
  }

  clear() {
    this.items.length = 0;
  }

  /** @returns {T[]} */
  toArray() {
    return [...this.items].sort(this.compare);
  }
}

/** A virtual-time min-heap. Insertion sequence breaks equal-time ties. */
export class EventQueue extends MinHeap {
  constructor() {
    super((a, b) => a.time - b.time || a.sequence - b.sequence);
    this.nextSequence = 1;
  }

  /**
   * @param {number} time
   * @param {string} type
   * @param {Record<string, unknown>} [data]
   * @returns {SimulationEvent}
   */
  schedule(time, type, data = {}) {
    assertInteger(time, 'event time');
    if (typeof type !== 'string' || type.length === 0) throw new TypeError('Event type must be a non-empty string');
    const event = { ...copy(data), time, sequence: this.nextSequence++, type };
    this.push(event);
    return event;
  }

  enqueue(time, type, data = {}) {
    return this.schedule(time, type, data);
  }

  get nextTime() {
    return this.peek()?.time ?? null;
  }
}

/** Deterministic fault-injecting network with directed hard-link failures. */
export class FaultInjectingNetwork {
  /**
   * @param {{
   *   nodeIds?: NodeId[], random?: Mulberry32, seed?: number,
   *   minLatencyMs?: number, maxLatencyMs?: number, dropRate?: number,
   *   duplicateRate?: number, reorderProbability?: number,
   *   schedule?: (message: Message, delayMs: number) => void,
   *   trace?: (kind: string, details: Record<string, unknown>) => void
   * }} [options]
   */
  constructor(options = {}) {
    this.nodeIds = [...(options.nodeIds ?? [])];
    this.random = options.random ?? new Mulberry32(options.seed ?? 1);
    this.minLatencyMs = options.minLatencyMs ?? 1;
    this.maxLatencyMs = options.maxLatencyMs ?? 5;
    this.dropRate = options.dropRate ?? 0;
    this.duplicateRate = options.duplicateRate ?? 0;
    this.reorderProbability = options.reorderProbability ?? 0;
    this.configure(options);
    this.schedule = options.schedule ?? (() => {});
    this.trace = options.trace ?? (() => {});
    /** @type {Set<string>} */
    this.droppedLinks = new Set();
    this.stats = { sent: 0, scheduled: 0, delivered: 0, dropped: 0, blocked: 0, duplicated: 0, reordered: 0 };
  }

  /** @param {Record<string, unknown>} options */
  configure(options) {
    const min = options.minLatencyMs ?? this.minLatencyMs;
    const max = options.maxLatencyMs ?? this.maxLatencyMs;
    assertInteger(min, 'minLatencyMs');
    assertInteger(max, 'maxLatencyMs');
    if (max < min) throw new RangeError('maxLatencyMs must be >= minLatencyMs');
    this.minLatencyMs = min;
    this.maxLatencyMs = max;
    for (const name of ['dropRate', 'duplicateRate', 'reorderProbability']) {
      const value = options[name] ?? this[name];
      assertProbability(value, name);
      this[name] = value;
    }
    return this;
  }

  /** @param {NodeId} from @param {NodeId} to */
  linkKey(from, to) {
    return `${stableStringify(from)}->${stableStringify(to)}`;
  }

  /** @param {NodeId} from @param {NodeId} to */
  allows(from, to) {
    return !this.droppedLinks.has(this.linkKey(from, to));
  }

  /** @param {NodeId} from @param {NodeId} to */
  dropLink(from, to) {
    this.droppedLinks.add(this.linkKey(from, to));
    this.trace('drop_link', { from, to });
    return this;
  }

  /** @param {NodeId[]} groupA @param {NodeId[]} groupB */
  partition(groupA, groupB) {
    for (const a of groupA) {
      for (const b of groupB) {
        this.droppedLinks.add(this.linkKey(a, b));
        this.droppedLinks.add(this.linkKey(b, a));
      }
    }
    this.trace('partition', { groupA: [...groupA], groupB: [...groupB] });
    return this;
  }

  /** @param {NodeId} nodeId */
  isolate(nodeId) {
    const peers = this.nodeIds.filter((id) => id !== nodeId);
    return this.partition([nodeId], peers);
  }

  healAll() {
    this.droppedLinks.clear();
    this.trace('heal_all', {});
    return this;
  }

  /** @param {Message} source */
  send(source) {
    const message = copy(source);
    this.stats.sent += 1;
    if (!this.allows(message.from, message.to)) {
      this.stats.blocked += 1;
      this.trace('network_blocked', { message });
      return 0;
    }
    if (this.random.chance(this.dropRate)) {
      this.stats.dropped += 1;
      this.trace('network_drop', { message });
      return 0;
    }

    const copies = this.random.chance(this.duplicateRate) ? 2 : 1;
    if (copies === 2) this.stats.duplicated += 1;
    for (let copyIndex = 0; copyIndex < copies; copyIndex += 1) {
      let latency = this.random.range(this.minLatencyMs, this.maxLatencyMs);
      if (this.random.chance(this.reorderProbability)) {
        latency += this.random.range(0, Math.max(1, this.maxLatencyMs - this.minLatencyMs + 1));
        this.stats.reordered += 1;
      }
      this.stats.scheduled += 1;
      this.schedule(copy(message), latency);
      this.trace('network_schedule', { message, copyIndex, latency });
    }
    return copies;
  }

  markDelivered() {
    this.stats.delivered += 1;
  }

  getState() {
    return {
      minLatencyMs: this.minLatencyMs,
      maxLatencyMs: this.maxLatencyMs,
      dropRate: this.dropRate,
      duplicateRate: this.duplicateRate,
      reorderProbability: this.reorderProbability,
      droppedLinks: [...this.droppedLinks].sort(),
      stats: { ...this.stats },
    };
  }
}

/** Deterministic put/get/compare-and-swap/delete state machine. */
export class KVStateMachine {
  /** @param {{ snapshot?: unknown, values?: Record<string, unknown> }} [options] */
  constructor(options = {}) {
    /** @type {Map<string, unknown>} */
    this.values = new Map();
    /** @type {Map<number, { ok: boolean, result: unknown }>} */
    this.operations = new Map();
    if (options.values) {
      for (const key of Object.keys(options.values).sort()) this.values.set(key, copy(options.values[key]));
    }
    if (options.snapshot !== undefined && options.snapshot !== null) this.restore(options.snapshot);
  }

  /** @param {string} key */
  get(key) {
    return this.values.has(key) ? copy(this.values.get(key)) : null;
  }

  /**
   * @param {{ opId?: number, type: string, key: string, arg?: unknown }} command
   * @returns {{ ok: boolean, result: unknown }}
   */
  apply(command) {
    if (command.opId !== undefined && this.operations.has(command.opId)) {
      return copy(this.operations.get(command.opId));
    }
    let outcome;
    const key = command.key;
    switch (command.type) {
      case 'put':
        this.values.set(key, copy(command.arg));
        outcome = { ok: true, result: copy(command.arg) };
        break;
      case 'get':
        outcome = { ok: true, result: this.get(key) };
        break;
      case 'cas': {
        const expected = Array.isArray(command.arg) ? command.arg[0] : command.arg?.expected;
        const value = Array.isArray(command.arg) ? command.arg[1] : command.arg?.value;
        const current = this.get(key);
        const changed = isDeepStrictEqual(current, expected ?? null);
        if (changed) this.values.set(key, copy(value));
        outcome = { ok: true, result: changed };
        break;
      }
      case 'delete': {
        const deleted = this.values.delete(key);
        outcome = { ok: true, result: deleted };
        break;
      }
      default:
        outcome = { ok: false, result: { error: `Unknown operation: ${command.type}` } };
    }
    if (command.opId !== undefined) this.operations.set(command.opId, copy(outcome));
    return copy(outcome);
  }

  execute(command) {
    return this.apply(command);
  }

  snapshot() {
    return {
      values: [...this.values.entries()]
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, value]) => [key, copy(value)]),
      operations: [...this.operations.entries()]
        .sort(([a], [b]) => a - b)
        .map(([opId, outcome]) => [opId, copy(outcome)]),
    };
  }

  /** @param {unknown} data */
  restore(data) {
    if (data === null || typeof data !== 'object' || !Array.isArray(data.values) || !Array.isArray(data.operations)) {
      throw new TypeError('Invalid KV snapshot');
    }
    this.values = new Map(data.values.map(([key, value]) => [key, copy(value)]));
    this.operations = new Map(data.operations.map(([opId, outcome]) => [opId, copy(outcome)]));
    return this;
  }

  getState() {
    return Object.fromEntries(this.values.entries());
  }
}

export class SafetyViolationError extends Error {
  /** @param {string} invariant @param {string} message @param {Record<string, unknown>} [details] */
  constructor(invariant, message, details = {}) {
    super(`${invariant}: ${message}`);
    this.name = 'SafetyViolationError';
    this.invariant = invariant;
    this.details = details;
  }
}

/** A deterministic discrete-event driver for a cluster of RaftNode instances. */
export class RaftSimulator {
  /**
   * @param {number | NodeId[] | {
   *   seed?: number, nodeIds?: NodeId[], nodes?: NodeId[] | number, clusterSize?: number, size?: number,
   *   minLatencyMs?: number, maxLatencyMs?: number, dropRate?: number, duplicateRate?: number,
   *   reorderProbability?: number, electionTimeoutMs?: number | number[], heartbeatIntervalMs?: number,
   *   autoStart?: boolean, snapshotThreshold?: number, maxEntriesPerAppend?: number,
   *   maxInflightAppends?: number, persistedStates?: Map<NodeId, object> | Record<string, object>,
   *   random?: Mulberry32, network?: FaultInjectingNetwork
   * }} [options]
   * @param {Record<string, unknown>} [extraOptions]
   */
  constructor(options = {}, extraOptions = {}) {
    if (typeof options === 'number') options = { ...extraOptions, clusterSize: options };
    else if (Array.isArray(options)) options = { ...extraOptions, nodeIds: options };
    if (options === null || typeof options !== 'object') throw new TypeError('Simulator options must be an object');

    const configuredIds = options.nodeIds ?? (Array.isArray(options.nodes) ? options.nodes : undefined);
    const count = options.clusterSize ?? options.size ?? (typeof options.nodes === 'number' ? options.nodes : 3);
    assertInteger(count, 'clusterSize', 1);
    this.nodeIds = configuredIds ? [...configuredIds] : Array.from({ length: count }, (_, index) => `n${index + 1}`);
    if (this.nodeIds.length === 0 || new Set(this.nodeIds).size !== this.nodeIds.length) {
      throw new RangeError('nodeIds must be non-empty and unique');
    }
    this.random = options.random ?? new Mulberry32(options.seed ?? 1);
    this.seed = options.seed ?? 1;
    this.time = 0;
    this.steps = 0;
    this.started = false;
    this.queue = new EventQueue();
    this.eventQueue = this.queue;
    /** @type {Map<NodeId, RaftNode>} */
    this.nodes = new Map();
    /** @type {Map<NodeId, object>} */
    this.persistedStates = new Map();
    this.persisted = this.persistedStates;
    /** @type {Map<NodeId, KVStateMachine>} */
    this.stateMachines = new Map();
    this.kv = this.stateMachines;
    /** @type {Set<NodeId>} */
    this.running = new Set();
    /** @type {Map<NodeId, number>} */
    this.electionGenerations = new Map();
    /** @type {Map<NodeId, number>} */
    this.nodeEpochs = new Map();
    /** @type {ClientHistoryEntry[]} */
    this.history = [];
    /** @type {Map<number, { nodeId: NodeId, index: number, term: number }>} */
    this.pendingOperations = new Map();
    /** @type {Array<Record<string, unknown>>} */
    this.trace = [];
    this.nextOperationId = 1;
    this.traceSequence = 0;
    this.snapshotThreshold = options.snapshotThreshold ?? 0;
    assertInteger(this.snapshotThreshold, 'snapshotThreshold');
    this.maxEntriesPerAppend = options.maxEntriesPerAppend ?? 100;
    this.maxInflightAppends = options.maxInflightAppends ?? 8;
    this.initialPersistedStates = options.persistedStates ?? new Map();

    const election = options.electionTimeoutMs ?? [100, 200];
    this.electionTimeoutRange = Array.isArray(election) ? [...election] : [election, election];
    if (this.electionTimeoutRange.length !== 2) throw new RangeError('electionTimeoutMs must be a number or [min, max]');
    assertInteger(this.electionTimeoutRange[0], 'minimum election timeout', 1);
    assertInteger(this.electionTimeoutRange[1], 'maximum election timeout', 1);
    if (this.electionTimeoutRange[1] < this.electionTimeoutRange[0]) {
      throw new RangeError('Maximum election timeout must be >= minimum');
    }
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 25;
    assertInteger(this.heartbeatIntervalMs, 'heartbeatIntervalMs', 1);

    this.network = options.network ?? new FaultInjectingNetwork({
      nodeIds: this.nodeIds,
      random: this.random,
      minLatencyMs: options.minLatencyMs,
      maxLatencyMs: options.maxLatencyMs,
      dropRate: options.dropRate,
      duplicateRate: options.duplicateRate,
      reorderProbability: options.reorderProbability,
    });
    this.network.nodeIds = this.nodeIds;
    this.network.random = this.random;
    this.network.schedule = (message, delay) => {
      this.queue.schedule(this.time + delay, 'rpc', { message });
    };
    this.network.trace = (kind, details) => this._trace(kind, details);

    /** @type {Map<number, Map<number, { nodeId: NodeId, entry: object }>>} */
    this.logWitnesses = new Map();
    /** @type {Map<number, object>} */
    this.appliedAtIndex = new Map();
    /** @type {Map<number, object>} */
    this.committedEntries = new Map();
    /** @type {WeakMap<RaftNode, Map<number, object>>} */
    this._verifiedEntries = new WeakMap();
    /** @type {WeakMap<RaftNode, number>} */
    this._verifiedPrefixFrontier = new WeakMap();
    /** @type {WeakMap<RaftNode, number>} */
    this._capturedCommitFrontier = new WeakMap();
    /** @type {Map<number, NodeId>} */
    this.leadersByTerm = new Map();

    this._trace('cluster_init', { nodeIds: this.nodeIds, seed: this.seed });
    for (const id of this.nodeIds) this._createNode(id, this._initialPersistedState(id));
    if (options.autoStart !== false) this.start();
  }

  get now() {
    return this.time;
  }

  get eventCount() {
    return this.steps;
  }

  /** @param {NodeId} id */
  _initialPersistedState(id) {
    if (this.initialPersistedStates instanceof Map) return this.initialPersistedStates.get(id);
    return this.initialPersistedStates?.[id];
  }

  /** @param {NodeId} id @param {object | undefined} persistedState */
  _createNode(id, persistedState) {
    this.running.add(id);
    if (!this.electionGenerations.has(id)) this.electionGenerations.set(id, 0);
    if (!this.nodeEpochs.has(id)) this.nodeEpochs.set(id, 0);
    const node = new RaftNode({
      id,
      peers: this.nodeIds.filter((peer) => peer !== id),
      persistedState,
      maxEntriesPerAppend: this.maxEntriesPerAppend,
      maxInflightAppends: this.maxInflightAppends,
      send: (message) => {
        if (this.running.has(id)) this.network.send(message);
      },
      persist: (state) => {
        this.persistedStates.set(id, copy(state));
      },
      apply: (entry) => this._apply(id, entry),
    });
    this.nodes.set(id, node);
    this.persistedStates.set(id, node.persistedState);
    const snapshotData = node.snapshot.lastIncludedIndex > 0 ? node.snapshot.data : null;
    this.stateMachines.set(id, new KVStateMachine(snapshotData === null ? {} : { snapshot: snapshotData }));
    return node;
  }

  start() {
    if (this.started) return false;
    this.started = true;
    this._trace('start', {});
    for (const id of this.nodeIds) {
      if (!this.running.has(id)) continue;
      this._resetElection(id);
      this._scheduleHeartbeat(id);
    }
    this.verifySafety();
    return true;
  }

  /** @param {NodeId} id */
  _resetElection(id) {
    if (!this.running.has(id)) return;
    const generation = (this.electionGenerations.get(id) ?? 0) + 1;
    this.electionGenerations.set(id, generation);
    const [minimum, maximum] = this.electionTimeoutRange;
    const timeout = this.random.range(minimum, maximum);
    this.queue.schedule(this.time + timeout, 'election', { nodeId: id, generation });
  }

  /** @param {NodeId} id */
  _scheduleHeartbeat(id) {
    const epoch = this.nodeEpochs.get(id) ?? 0;
    this.queue.schedule(this.time + this.heartbeatIntervalMs, 'heartbeat', { nodeId: id, epoch });
  }

  /** @param {number} time @param {string} type @param {Record<string, unknown>} [data] */
  schedule(time, type, data = {}) {
    return this.queue.schedule(time, type, data);
  }

  scheduleEvent(time, type, data = {}) {
    return this.schedule(time, type, data);
  }

  /** @param {string} kind @param {Record<string, unknown>} details */
  _trace(kind, details) {
    this.trace.push({ sequence: ++this.traceSequence, time: this.time, kind, ...copy(details) });
  }

  /** @returns {SimulationEvent | null} */
  step() {
    const event = this.queue.pop();
    if (!event) return null;
    if (!this.started) this.started = true;
    this.time = event.time;
    this.steps += 1;
    this._trace('event', { eventSequence: event.sequence, eventType: event.type });

    switch (event.type) {
      case 'rpc':
        this._deliver(/** @type {Message} */ (event.message));
        break;
      case 'election': {
        const node = this.nodes.get(event.nodeId);
        if (node && this.running.has(event.nodeId)
          && this.electionGenerations.get(event.nodeId) === event.generation) {
          node.electionTimeout();
          this._trace('election_timeout', { nodeId: event.nodeId, term: node.currentTerm, role: node.role });
          this._resetElection(event.nodeId);
        }
        break;
      }
      case 'heartbeat': {
        const node = this.nodes.get(event.nodeId);
        if (node && this.running.has(event.nodeId) && this.nodeEpochs.get(event.nodeId) === event.epoch) {
          if (node.role === LEADER) node.heartbeat();
          this._scheduleHeartbeat(event.nodeId);
        }
        break;
      }
      case 'client_op':
        this._runClientOperation(event);
        break;
      case 'fault':
        this._runFault(event);
        break;
      case 'restart':
        this.restartNode(event.nodeId);
        break;
      default:
        this._trace('custom_event', { event: { ...event } });
    }

    this._captureCommittedEntries();
    this.verifySafety();
    return event;
  }

  /** @param {Message} message */
  _deliver(message) {
    const node = this.nodes.get(message.to);
    if (!node || !this.running.has(message.to)) {
      this._trace('rpc_discard', { message, reason: 'node_down' });
      return;
    }
    this.network.markDelivered();
    const previousTerm = node.currentTerm;
    const response = node.receive(copy(message));
    this._trace('rpc_receive', { message, receiverTerm: node.currentTerm, receiverRole: node.role });
    if ((message.type === 'AppendEntries' || message.type === 'InstallSnapshot')
      && message.payload.term >= previousTerm) {
      this._resetElection(message.to);
    } else if (message.type === 'RequestVote' && message.payload.term >= previousTerm
      && response?.payload?.voteGranted) {
      this._resetElection(message.to);
    }
  }

  /** @param {Record<string, unknown>} event */
  _runFault(event) {
    switch (event.action) {
      case 'crash': this.crashNode(event.nodeId); break;
      case 'restart': this.restartNode(event.nodeId); break;
      case 'partition': this.partition(event.groupA, event.groupB); break;
      case 'isolate': this.isolate(event.nodeId); break;
      case 'dropLink': this.dropLink(event.from, event.to); break;
      case 'healAll': this.healAll(); break;
      default: throw new TypeError(`Unknown fault action: ${event.action}`);
    }
  }

  /** @param {number} targetTime @param {{ maxEvents?: number }} [options] */
  runUntil(targetTime, options = {}) {
    assertInteger(targetTime, 'targetTime');
    const maxEvents = options.maxEvents ?? 100000;
    assertInteger(maxEvents, 'maxEvents', 1);
    let processed = 0;
    while (this.queue.nextTime !== null && this.queue.nextTime <= targetTime) {
      if (processed >= maxEvents) throw new RangeError(`Simulation exceeded ${maxEvents} events before ${targetTime}`);
      this.step();
      processed += 1;
    }
    return processed;
  }

  /** @param {number} durationMs @param {{ maxEvents?: number }} [options] */
  runFor(durationMs, options = {}) {
    assertInteger(durationMs, 'durationMs');
    return this.runUntil(this.time + durationMs, options);
  }

  /** Process at most maxEvents queued events. */
  run(maxEvents = 1000) {
    assertInteger(maxEvents, 'maxEvents', 1);
    let processed = 0;
    while (processed < maxEvents && this.queue.size > 0) {
      this.step();
      processed += 1;
    }
    return processed;
  }

  /** @param {number | { timeoutMs?: number, nodeIds?: NodeId[] }} [options] */
  waitForLeader(options = {}) {
    if (typeof options === 'number') options = { timeoutMs: options };
    const deadline = this.time + (options.timeoutMs ?? 5000);
    const eligible = options.nodeIds ? new Set(options.nodeIds) : null;
    while (true) {
      const leader = selectLeader(this.nodes, this.running, eligible);
      if (leader !== null) return leader;
      if (this.time >= deadline || this.queue.nextTime === null) {
        throw new RangeError(`No leader elected by virtual time ${deadline}`);
      }
      this.step();
    }
  }

  getLeader() {
    return selectLeader(this.nodes, this.running);
  }

  /**
   * @param {string | { clientId?: string, type: string, key: string, arg?: unknown, nodeId?: NodeId, atTime?: number }} clientIdOrOperation
   * @param {string} [type]
   * @param {string} [key]
   * @param {unknown} [arg]
   * @param {{ nodeId?: NodeId, atTime?: number }} [options]
   * @returns {number} opId
   */
  submit(clientIdOrOperation, type, key, arg, options = {}) {
    let operation;
    if (clientIdOrOperation !== null && typeof clientIdOrOperation === 'object') {
      operation = { ...clientIdOrOperation };
    } else {
      operation = { clientId: clientIdOrOperation, type, key, arg, ...options };
    }
    if (typeof operation.type !== 'string' || typeof operation.key !== 'string') {
      throw new TypeError('Client operations require string type and key');
    }
    const opId = this.nextOperationId++;
    const invokeTime = operation.atTime ?? this.time;
    assertInteger(invokeTime, 'invokeTime');
    const record = {
      opId,
      clientId: operation.clientId ?? 'client',
      type: operation.type,
      key: operation.key,
      arg: copy(operation.arg),
      invokeTime,
      completeTime: null,
      result: null,
      ok: false,
    };
    this.history.push(record);
    this.queue.schedule(invokeTime, 'client_op', {
      opId,
      clientId: record.clientId,
      type: record.type,
      key: record.key,
      arg: record.arg,
      nodeId: operation.nodeId,
    });
    return opId;
  }

  submitOperation(...args) {
    return this.submit(...args);
  }

  clientOp(...args) {
    return this.submit(...args);
  }

  /** @param {NodeId} nodeId @param {{ clientId?: string, type: string, key: string, arg?: unknown, atTime?: number }} operation */
  propose(nodeId, operation) {
    return this.submit({ ...operation, nodeId });
  }

  /** @param {SimulationEvent | Record<string, unknown>} event */
  _runClientOperation(event) {
    const record = this.history.find((entry) => entry.opId === event.opId);
    if (!record || record.completeTime !== null) return;
    let node = event.nodeId === undefined || event.nodeId === null ? this.getLeader() : this.nodes.get(event.nodeId);
    if (!node || !this.running.has(node.id)) {
      this._completeRejected(record, { error: 'NODE_DOWN', nodeId: event.nodeId ?? null });
      return;
    }
    const proposal = node.propose({ opId: record.opId, clientId: record.clientId, type: record.type, key: record.key, arg: record.arg });
    if (!proposal.ok) {
      this._completeRejected(record, { error: 'NOT_LEADER', leaderId: proposal.leaderId });
      return;
    }
    this.pendingOperations.set(record.opId, { nodeId: node.id, index: proposal.index, term: proposal.term });
    this._trace('client_propose', { opId: record.opId, nodeId: node.id, index: proposal.index, term: proposal.term });
  }

  /** @param {ClientHistoryEntry} record @param {unknown} result */
  _completeRejected(record, result) {
    record.completeTime = this.time;
    record.result = copy(result);
    record.ok = false;
    this._trace('client_complete', { opId: record.opId, ok: false, result: record.result });
  }

  /** @param {NodeId} nodeId @param {object} entry */
  _apply(nodeId, entry) {
    if (entry.type === 'SNAPSHOT') {
      this.stateMachines.set(nodeId, new KVStateMachine({ snapshot: entry.data }));
      this._trace('snapshot_apply', { nodeId, index: entry.index });
      return;
    }

    const previous = this.appliedAtIndex.get(entry.index);
    if (previous && !isDeepStrictEqual(previous, entry)) {
      throw new SafetyViolationError('State Machine Safety', 'Different commands applied at the same index', {
        index: entry.index, first: previous, second: entry, nodeId,
      });
    }
    this.appliedAtIndex.set(entry.index, copy(entry));

    let outcome = { ok: true, result: null };
    if (entry.type === EntryType.COMMAND) outcome = this.stateMachines.get(nodeId).apply(entry.command);
    if (entry.type === EntryType.COMMAND && entry.command.opId !== undefined) {
      const record = this.history.find((item) => item.opId === entry.command.opId);
      if (record && record.completeTime === null) {
        record.completeTime = this.time;
        record.result = copy(outcome.result);
        record.ok = outcome.ok;
        this.pendingOperations.delete(record.opId);
        this._trace('client_complete', { opId: record.opId, ok: record.ok, result: record.result, nodeId, index: entry.index });
      }
    }
    if (this.snapshotThreshold > 0) {
      const node = this.nodes.get(nodeId);
      if (node.log.length > this.snapshotThreshold && node.lastApplied > node.snapshot.lastIncludedIndex) {
        this.compactLog(nodeId, node.lastApplied);
      }
    }
  }

  /** @param {number} opId @param {number | { timeoutMs?: number }} [options] */
  waitForCommit(opId, options = {}) {
    if (typeof options === 'number') options = { timeoutMs: options };
    const deadline = this.time + (options.timeoutMs ?? 5000);
    while (true) {
      const record = this.history.find((entry) => entry.opId === opId);
      if (!record) throw new RangeError(`Unknown operation ${opId}`);
      if (record.completeTime !== null) return copy(record);
      if (this.time >= deadline || this.queue.nextTime === null) {
        throw new RangeError(`Operation ${opId} did not complete by virtual time ${deadline}`);
      }
      this.step();
    }
  }

  /** @param {NodeId} id */
  crashNode(id) {
    if (!this.nodeIds.includes(id)) throw new RangeError(`Unknown node: ${id}`);
    if (!this.running.has(id)) return false;
    this.running.delete(id);
    this.nodeEpochs.set(id, (this.nodeEpochs.get(id) ?? 0) + 1);
    this.electionGenerations.set(id, (this.electionGenerations.get(id) ?? 0) + 1);
    this.nodes.delete(id);
    this.stateMachines.delete(id);
    this._trace('crash', { nodeId: id, persistedState: this.persistedStates.get(id) });
    return true;
  }

  /** @param {NodeId} id */
  restartNode(id) {
    if (!this.nodeIds.includes(id)) throw new RangeError(`Unknown node: ${id}`);
    if (this.running.has(id)) return false;
    const node = this._createNode(id, this.persistedStates.get(id));
    this._trace('restart', { nodeId: id, term: node.currentTerm, lastLogIndex: node.lastLogIndex });
    if (this.started) {
      this._resetElection(id);
      this._scheduleHeartbeat(id);
    }
    return true;
  }

  /** @param {NodeId} id @param {number} delayMs */
  scheduleRestart(id, delayMs) {
    assertInteger(delayMs, 'delayMs');
    return this.queue.schedule(this.time + delayMs, 'restart', { nodeId: id });
  }

  partition(groupA, groupB) {
    this.network.partition(groupA, groupB);
    return this;
  }

  isolate(nodeId) {
    this.network.isolate(nodeId);
    return this;
  }

  dropLink(from, to) {
    this.network.dropLink(from, to);
    return this;
  }

  healAll() {
    this.network.healAll();
    return this;
  }

  /** @param {NodeId} nodeId @param {number} [upToIndex] */
  compactLog(nodeId, upToIndex) {
    const node = this.nodes.get(nodeId);
    if (!node || !this.running.has(nodeId)) throw new RangeError(`Node ${nodeId} is not running`);
    const index = upToIndex ?? node.commitIndex;
    const snapshot = node.compactLog(index, this.stateMachines.get(nodeId).snapshot());
    this._trace('compact', { nodeId, snapshot });
    return snapshot;
  }

  compact(nodeId, upToIndex) {
    return this.compactLog(nodeId, upToIndex);
  }

  _captureCommittedEntries() {
    for (const node of this.nodes.values()) {
      const startIndex = Math.max(
        node.snapshot.lastIncludedIndex + 1,
        (this._capturedCommitFrontier.get(node) ?? 0) + 1,
      );
      for (let index = startIndex; index <= node.commitIndex; index += 1) {
        const entry = node.getEntry(index);
        if (!entry) continue;
        const known = this.committedEntries.get(index);
        if (known) {
          if (!isDeepStrictEqual(known, entry)) {
            throw new SafetyViolationError('State Machine Safety', 'Committed entries differ at one index', {
              index, first: known, second: entry, nodeId: node.id,
            });
          }
        } else {
          this.committedEntries.set(index, copy(entry));
        }
      }
      if (node.commitIndex >= startIndex) {
        this._capturedCommitFrontier.set(node, node.commitIndex);
      }
    }
  }

  /** @param {RaftNode} first @param {RaftNode} second @param {number} index */
  _verifyMatchingPrefix(first, second, index) {
    for (let earlier = 1; earlier < index; earlier += 1) {
      const a = first.getEntry(earlier);
      const b = second.getEntry(earlier);
      if (a && b && !isDeepStrictEqual(a, b)) {
        throw new SafetyViolationError('Log Matching', 'Equal index and term have different prefixes', {
          index, term: first.getEntry(index)?.term, earlier, nodes: [first.id, second.id], first: a, second: b,
        });
      }
    }
    const base = first.snapshot.lastIncludedIndex;
    if (base === second.snapshot.lastIncludedIndex && base <= index
      && first.snapshot.lastIncludedTerm !== second.snapshot.lastIncludedTerm) {
      throw new SafetyViolationError('Log Matching', 'Equal snapshot indices have different terms', {
        index: base, nodes: [first.id, second.id],
      });
    }
  }

  /** Verify all four Raft safety invariants at the current virtual-time step. */
  verifySafety() {
    for (const node of this.nodes.values()) {
      if (!this.running.has(node.id)) continue;
      if (node.role === LEADER) {
        const existing = this.leadersByTerm.get(node.currentTerm);
        if (existing !== undefined && existing !== node.id) {
          throw new SafetyViolationError('Election Safety', 'Two leaders observed in one term', {
            term: node.currentTerm, first: existing, second: node.id,
          });
        }
        this.leadersByTerm.set(node.currentTerm, node.id);
      }

      let verified = this._verifiedEntries.get(node);
      if (verified === undefined) {
        verified = new Map();
        this._verifiedEntries.set(node, verified);
      }
      let prefixFrontier = this._verifiedPrefixFrontier.get(node) ?? node.snapshot.lastIncludedIndex;
      for (const entry of node.log) {
        const cached = verified.get(entry.index);
        if (cached === entry && entry.index <= prefixFrontier) {
          continue;
        }
        let terms = this.logWitnesses.get(entry.index);
        if (!terms) {
          terms = new Map();
          this.logWitnesses.set(entry.index, terms);
        }
        const witness = terms.get(entry.term);
        if (witness) {
          if (!isDeepStrictEqual(witness.entry, entry)) {
            throw new SafetyViolationError('Log Matching', 'Equal index and term contain different entries', {
              index: entry.index, term: entry.term, nodes: [witness.nodeId, node.id], first: witness.entry, second: entry,
            });
          }
          const witnessNode = this.nodes.get(witness.nodeId);
          if (witnessNode && isDeepStrictEqual(witnessNode.getEntry(entry.index), entry)) {
            if (cached !== entry || entry.index > prefixFrontier) {
              this._verifyMatchingPrefix(witnessNode, node, entry.index);
            }
          }
        } else {
          terms.set(entry.term, { nodeId: node.id, entry: copy(entry) });
        }
        verified.set(entry.index, entry);
        if (entry.index === prefixFrontier + 1) {
          prefixFrontier = entry.index;
        } else if (entry.index <= prefixFrontier && cached !== entry) {
          prefixFrontier = entry.index;
        }
      }
      if (node.log.length === 0) {
        prefixFrontier = node.snapshot.lastIncludedIndex;
      }
      this._verifiedPrefixFrontier.set(node, prefixFrontier);
    }

    for (const leader of this.nodes.values()) {
      if (!this.running.has(leader.id) || leader.role !== LEADER) continue;
      for (const [index, committed] of this.committedEntries) {
        if (committed.term >= leader.currentTerm || index <= leader.snapshot.lastIncludedIndex) continue;
        const local = leader.getEntry(index);
        if (!local || !isDeepStrictEqual(local, committed)) {
          throw new SafetyViolationError('Leader Completeness', 'A future leader is missing a committed entry', {
            leaderId: leader.id, leaderTerm: leader.currentTerm, index, committed, local,
          });
        }
      }
    }

    return {
      ok: true,
      electionSafety: true,
      logMatching: true,
      stateMachineSafety: true,
      leaderCompleteness: true,
    };
  }

  checkInvariants() {
    return this.verifySafety();
  }

  checkSafety() {
    return this.verifySafety();
  }

  assertSafety() {
    return this.verifySafety();
  }

  /** @param {number} [limit] */
  exportTrace(limit = this.trace.length) {
    assertInteger(limit, 'trace limit');
    return copy(limit === 0 ? [] : this.trace.slice(-limit));
  }

  /** @param {number} [limit] */
  formatTrace(limit = this.trace.length) {
    return this.exportTrace(limit).map((entry) => {
      const { sequence, time, kind, ...details } = entry;
      return `${time} #${sequence} ${kind} ${stableStringify(details)}`;
    }).join('\n');
  }

  getState() {
    return {
      seed: this.seed,
      randomState: this.random.state,
      time: this.time,
      steps: this.steps,
      nextOperationId: this.nextOperationId,
      nodes: this.nodeIds.map((id) => {
        const node = this.nodes.get(id);
        return {
          id,
          running: this.running.has(id),
          role: node?.role ?? null,
          currentTerm: node?.currentTerm ?? null,
          votedFor: node?.votedFor ?? null,
          leaderId: node?.leaderId ?? null,
          commitIndex: node?.commitIndex ?? null,
          lastApplied: node?.lastApplied ?? null,
          lastLogIndex: node?.lastLogIndex ?? null,
          log: node ? copy(node.log) : null,
          snapshot: node ? copy(node.snapshot) : null,
          persistedState: copy(this.persistedStates.get(id)),
          values: this.stateMachines.has(id) ? this.stateMachines.get(id).getState() : null,
        };
      }),
      history: copy(this.history),
      network: this.network.getState(),
      queue: this.queue.toArray(),
      committedEntries: [...this.committedEntries.entries()].map(([index, entry]) => [index, copy(entry)]),
    };
  }

  exportState() {
    return stableStringify(this.getState());
  }
}

/**
 * Check completed successful KV operations using backtracking and real-time precedence.
 * Incomplete and rejected operations do not constrain the sequential witness.
 * @param {ClientHistoryEntry[]} history
 * @returns {{ ok: boolean, linearization: number[] }}
 */
export function checkLinearizability(history) {
  const operations = history.filter((entry) => entry.completeTime !== null && entry.ok)
    .map((entry) => copy(entry))
    .sort((a, b) => a.invokeTime - b.invokeTime || a.completeTime - b.completeTime || a.opId - b.opId);
  const predecessors = operations.map((operation, index) => operations.map((other, otherIndex) => (
    otherIndex !== index && other.completeTime <= operation.invokeTime
  )));

  /** @param {Map<string, unknown>} values @param {boolean[]} done @returns {number[] | null} */
  function search(values, done) {
    if (done.every(Boolean)) return [];
    for (let index = 0; index < operations.length; index += 1) {
      if (done[index] || predecessors[index].some((required, other) => required && !done[other])) continue;
      const operation = operations[index];
      const nextValues = new Map([...values].map(([key, value]) => [key, copy(value)]));
      const current = nextValues.has(operation.key) ? nextValues.get(operation.key) : null;
      let valid = true;
      switch (operation.type) {
        case 'put':
          if (!isDeepStrictEqual(operation.result, operation.arg)) valid = false;
          else nextValues.set(operation.key, copy(operation.arg));
          break;
        case 'get':
          valid = isDeepStrictEqual(operation.result, current);
          break;
        case 'cas': {
          const expected = Array.isArray(operation.arg) ? operation.arg[0] : operation.arg?.expected;
          const value = Array.isArray(operation.arg) ? operation.arg[1] : operation.arg?.value;
          const changed = isDeepStrictEqual(current, expected ?? null);
          valid = operation.result === changed;
          if (valid && changed) nextValues.set(operation.key, copy(value));
          break;
        }
        case 'delete': {
          const deleted = nextValues.has(operation.key);
          valid = operation.result === deleted;
          if (valid) nextValues.delete(operation.key);
          break;
        }
        default:
          valid = false;
      }
      if (!valid) continue;
      const nextDone = [...done];
      nextDone[index] = true;
      const suffix = search(nextValues, nextDone);
      if (suffix) return [operation.opId, ...suffix];
    }
    return null;
  }

  const witness = search(new Map(), operations.map(() => false));
  return { ok: witness !== null, linearization: witness ?? [] };
}

export function isLinearizable(history) {
  return checkLinearizability(history).ok;
}

export { RaftSimulator as Simulator, RaftSimulator as ClusterDriver, FaultInjectingNetwork as Network, KVStateMachine as DeterministicKV };
export default RaftSimulator;
