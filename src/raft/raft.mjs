// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
export const FOLLOWER = 'FOLLOWER';
export const CANDIDATE = 'CANDIDATE';
export const LEADER = 'LEADER';

export const EntryType = Object.freeze({
  COMMAND: 'COMMAND',
  NOOP: 'NOOP',
  CONFIG: 'CONFIG',
});

const VALID_ENTRY_TYPES = new Set(Object.values(EntryType));

/**
 * @typedef {string | number} NodeId
 * @typedef {{ term: number, index: number, type: 'COMMAND' | 'NOOP' | 'CONFIG', command: unknown }} LogEntry
 * @typedef {{ lastIncludedIndex: number, lastIncludedTerm: number, data: unknown }} Snapshot
 * @typedef {{ currentTerm: number, votedFor: NodeId | null, log: LogEntry[], snapshot: Snapshot | null }} PersistedState
 * @typedef {{ from: NodeId, to: NodeId, type: string, payload: Record<string, unknown> }} Message
 * @typedef {(message: Message) => void} SendCallback
 * @typedef {(state: PersistedState, id: NodeId) => void} PersistCallback
 * @typedef {(entry: LogEntry | { type: 'SNAPSHOT', index: number, term: number, command: unknown, data: unknown, snapshot: unknown }) => void} ApplyCallback
 * @typedef {{
 *   id: NodeId,
 *   peers?: NodeId[],
 *   send?: SendCallback,
 *   persist?: PersistCallback,
 *   apply?: ApplyCallback,
 *   persistedState?: PersistedState,
 *   maxEntriesPerAppend?: number,
 *   maxInflightAppends?: number,
 *   maxSnapshotChunkSize?: number,
 *   preVote?: boolean
 * }} RaftOptions
 */

/** @param {unknown} value @returns {asserts value is NodeId} */
function assertNodeId(value) {
  if ((typeof value !== 'string' && typeof value !== 'number') || value === ''
    || (typeof value === 'number' && !Number.isFinite(value))) {
    throw new TypeError('Raft node ids must be non-empty strings or finite numbers');
  }
}

/** @param {unknown} value @param {string} name @param {number} [minimum] */
function assertInteger(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be a safe integer >= ${minimum}`);
  }
}

/** @template T @param {T} value @returns {T} */
function copy(value) {
  return structuredClone(value);
}

/** @param {Snapshot | null} snapshot @returns {Snapshot} */
function normalizeSnapshot(snapshot) {
  if (snapshot === null || snapshot === undefined) {
    return { lastIncludedIndex: 0, lastIncludedTerm: 0, data: null };
  }
  assertInteger(snapshot.lastIncludedIndex, 'snapshot.lastIncludedIndex');
  assertInteger(snapshot.lastIncludedTerm, 'snapshot.lastIncludedTerm');
  if (snapshot.lastIncludedIndex === 0 && snapshot.lastIncludedTerm !== 0) {
    throw new RangeError('The empty snapshot base must have term zero');
  }
  return {
    lastIncludedIndex: snapshot.lastIncludedIndex,
    lastIncludedTerm: snapshot.lastIncludedTerm,
    data: copy(snapshot.data),
  };
}

/** @param {LogEntry} entry @param {number} [expectedIndex] @returns {LogEntry} */
function normalizeEntry(entry, expectedIndex) {
  if (entry === null || typeof entry !== 'object') {
    throw new TypeError('Log entries must be objects');
  }
  assertInteger(entry.index, 'entry.index', 1);
  assertInteger(entry.term, 'entry.term');
  if (expectedIndex !== undefined && entry.index !== expectedIndex) {
    throw new RangeError(`Expected log index ${expectedIndex}, received ${entry.index}`);
  }
  const type = entry.type ?? EntryType.COMMAND;
  if (!VALID_ENTRY_TYPES.has(type)) {
    throw new TypeError(`Unknown Raft log entry type: ${type}`);
  }
  return { term: entry.term, index: entry.index, type, command: copy(entry.command) };
}

/** @param {unknown} value @returns {value is Uint8Array | string} */
function isChunkable(value) {
  return typeof value === 'string' || value instanceof Uint8Array;
}

/** @param {unknown} value @returns {number} */
function chunkSize(value) {
  if (typeof value === 'string' || value instanceof Uint8Array || Array.isArray(value)) {
    return value.length;
  }
  return 1;
}

/** @param {unknown[]} chunks @returns {unknown} */
function joinChunks(chunks) {
  if (chunks.length === 1) return copy(chunks[0]);
  if (chunks.every((chunk) => typeof chunk === 'string')) return chunks.join('');
  if (chunks.every((chunk) => chunk instanceof Uint8Array)) {
    const length = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
    const result = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  }
  return copy(chunks);
}

/**
 * A deterministic Raft protocol state machine. The caller owns clocks, sockets,
 * client state machines, and durable storage; every outbound RPC is a message
 * descriptor passed to the injected send callback.
 */
export class RaftNode {
  /** @param {RaftOptions} options */
  constructor(options) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('RaftNode options must be an object');
    }
    assertNodeId(options.id);
    this.id = options.id;
    this.nodeId = options.id;
    this.peers = [...new Set(options.peers ?? [])].filter((peer) => peer !== this.id);
    for (const peer of this.peers) assertNodeId(peer);

    this.maxEntriesPerAppend = options.maxEntriesPerAppend ?? 100;
    this.maxInflightAppends = options.maxInflightAppends ?? 8;
    this.maxSnapshotChunkSize = options.maxSnapshotChunkSize ?? 64 * 1024;
    assertInteger(this.maxEntriesPerAppend, 'maxEntriesPerAppend', 1);
    assertInteger(this.maxInflightAppends, 'maxInflightAppends', 1);
    assertInteger(this.maxSnapshotChunkSize, 'maxSnapshotChunkSize', 1);

    this.send = options.send ?? (() => {});
    this.persist = options.persist ?? (() => {});
    this.apply = options.apply ?? (() => {});
    this.preVoteEnabled = options.preVote ?? true;

    const restored = options.persistedState;
    this.currentTerm = restored?.currentTerm ?? 0;
    this.votedFor = restored?.votedFor ?? null;
    assertInteger(this.currentTerm, 'currentTerm');
    if (this.votedFor !== null) assertNodeId(this.votedFor);
    this.snapshot = normalizeSnapshot(restored?.snapshot ?? null);
    this.log = [];
    let expectedIndex = this.snapshot.lastIncludedIndex + 1;
    for (const entry of restored?.log ?? []) {
      this.log.push(normalizeEntry(entry, expectedIndex));
      expectedIndex += 1;
    }

    this.role = FOLLOWER;
    this.leaderId = null;
    this.commitIndex = this.snapshot.lastIncludedIndex;
    this.lastApplied = this.snapshot.lastIncludedIndex;
    this.votes = new Set();
    this.electionTerm = 0;
    this.preVoteActive = false;
    this.preVoteTerm = 0;
    this.preVotes = new Set();

    /** @type {Map<NodeId, number>} */
    this.nextIndex = new Map();
    /** @type {Map<NodeId, number>} */
    this.matchIndex = new Map();
    /** @type {Map<NodeId, Array<{ id: number, prevLogIndex: number, lastIndex: number }>>} */
    this.pendingAppends = new Map();
    this.nextRequestId = 1;

    /** @type {Map<number, { id: number, index: number, term: number, voters: Set<NodeId>, confirmed: boolean }>} */
    this.readIndices = new Map();
    this.nextReadId = 1;
    /** @type {Map<NodeId, { term: number, lastIncludedIndex: number, lastIncludedTerm: number, chunks: unknown[], received: number }>} */
    this.pendingSnapshots = new Map();
  }

  /** @returns {NodeId | string} */
  get state() {
    return this.role;
  }

  /** @returns {number} */
  get lastLogIndex() {
    return this.log.length === 0
      ? this.snapshot.lastIncludedIndex
      : this.log[this.log.length - 1].index;
  }

  /** @returns {number} */
  get lastLogTerm() {
    return this.termAt(this.lastLogIndex);
  }

  /** @returns {number} */
  get quorumSize() {
    return Math.floor((this.peers.length + 1) / 2) + 1;
  }

  /** @returns {PersistedState} */
  get persistedState() {
    return copy({
      currentTerm: this.currentTerm,
      votedFor: this.votedFor,
      log: this.log,
      snapshot: this.snapshot.lastIncludedIndex === 0 ? null : this.snapshot,
    });
  }

  _persist() {
    this.persist(this.persistedState, this.id);
  }

  /** @param {number} index @returns {number} */
  logOffset(index) {
    return index - this.snapshot.lastIncludedIndex - 1;
  }

  /** @param {number} index @returns {LogEntry | null} */
  getEntry(index) {
    const offset = this.logOffset(index);
    return offset >= 0 && offset < this.log.length ? this.log[offset] : null;
  }

  /** @param {number} index @returns {number} */
  termAt(index) {
    if (index === this.snapshot.lastIncludedIndex) return this.snapshot.lastIncludedTerm;
    return this.getEntry(index)?.term ?? 0;
  }

  /** @param {number} index @param {number} [limit] @returns {LogEntry[]} */
  entriesFrom(index, limit = this.maxEntriesPerAppend) {
    const start = Math.max(index, this.snapshot.lastIncludedIndex + 1);
    return copy(this.log.slice(this.logOffset(start), this.logOffset(start) + limit));
  }

  /** @param {NodeId} to @param {string} type @param {Record<string, unknown>} payload @returns {Message} */
  _send(to, type, payload) {
    const message = { from: this.id, to, type, payload };
    this.send(message);
    return message;
  }

  /** @param {NodeId} to @param {string} type @param {Record<string, unknown>} payload @returns {Message} */
  _reply(to, type, payload) {
    return this._send(to, type, payload);
  }

  /** @param {number} term @param {NodeId | null} [leaderId] @returns {boolean} */
  becomeFollower(term, leaderId = null) {
    assertInteger(term, 'term');
    if (term < this.currentTerm) return false;
    const newTerm = term > this.currentTerm;
    if (newTerm) {
      this.currentTerm = term;
      this.votedFor = null;
    }
    this.role = FOLLOWER;
    this.leaderId = leaderId;
    this.preVoteActive = false;
    this.preVotes.clear();
    this.votes.clear();
    this.readIndices.clear();
    this.pendingAppends.clear();
    if (newTerm) this._persist();
    return true;
  }

  /** @param {number} term @param {NodeId | null} [leaderId] */
  stepDown(term, leaderId = null) {
    return this.becomeFollower(term, leaderId);
  }

  /** Begin the non-disruptive pre-vote phase without changing currentTerm. */
  startPreVote() {
    if (this.role === LEADER) return false;
    this.preVoteActive = true;
    this.preVoteTerm = this.currentTerm + 1;
    this.preVotes = new Set([this.id]);
    for (const peer of this.peers) {
      this._send(peer, 'RequestPreVote', {
        term: this.preVoteTerm,
        candidateId: this.id,
        lastLogIndex: this.lastLogIndex,
        lastLogTerm: this.lastLogTerm,
      });
    }
    if (this.preVotes.size >= this.quorumSize) this.startElection();
    return true;
  }

  /** Start a real election, incrementing and persisting the term exactly once. */
  startElection() {
    if (this.role === LEADER) return false;
    this.currentTerm += 1;
    this.role = CANDIDATE;
    this.leaderId = null;
    this.votedFor = this.id;
    this.electionTerm = this.currentTerm;
    this.votes = new Set([this.id]);
    this.preVoteActive = false;
    this.preVotes.clear();
    this.readIndices.clear();
    this.pendingAppends.clear();
    this._persist();

    for (const peer of this.peers) {
      this._send(peer, 'RequestVote', {
        term: this.currentTerm,
        candidateId: this.id,
        lastLogIndex: this.lastLogIndex,
        lastLogTerm: this.lastLogTerm,
      });
    }
    if (this.votes.size >= this.quorumSize) this._becomeLeader();
    return true;
  }

  /** Drive an election timeout; pre-vote can be disabled for classic Raft. */
  electionTimeout() {
    return this.preVoteEnabled ? this.startPreVote() : this.startElection();
  }

  /** Alias used by deterministic event drivers. */
  timeout() {
    return this.electionTimeout();
  }

  _becomeLeader() {
    if (this.role !== CANDIDATE || this.electionTerm !== this.currentTerm) return;
    this.role = LEADER;
    this.leaderId = this.id;
    this.nextIndex.clear();
    this.matchIndex.clear();
    this.pendingAppends.clear();
    this.readIndices.clear();
    for (const peer of this.peers) {
      this.nextIndex.set(peer, this.lastLogIndex + 2);
      this.matchIndex.set(peer, 0);
      this.pendingAppends.set(peer, []);
    }
    this._appendLocal(EntryType.NOOP, null);
    this.broadcastAppendEntries();
  }

  /** @param {'COMMAND' | 'NOOP' | 'CONFIG'} type @param {unknown} command @returns {LogEntry} */
  _appendLocal(type, command) {
    const entry = {
      term: this.currentTerm,
      index: this.lastLogIndex + 1,
      type,
      command: copy(command),
    };
    this.log.push(entry);
    this._persist();
    this._advanceLeaderCommit();
    return entry;
  }

  /** @param {unknown} command @returns {{ ok: boolean, index: number | null, term: number, leaderId: NodeId | null }} */
  propose(command) {
    if (this.role !== LEADER) {
      return { ok: false, index: null, term: this.currentTerm, leaderId: this.leaderId };
    }
    const entry = this._appendLocal(EntryType.COMMAND, command);
    this.broadcastAppendEntries();
    return { ok: true, index: entry.index, term: entry.term, leaderId: this.id };
  }

  /** @param {unknown} command */
  proposeConfig(command) {
    if (this.role !== LEADER) {
      return { ok: false, index: null, term: this.currentTerm, leaderId: this.leaderId };
    }
    const entry = this._appendLocal(EntryType.CONFIG, command);
    this.broadcastAppendEntries();
    return { ok: true, index: entry.index, term: entry.term, leaderId: this.id };
  }

  /**
   * @param {{ candidateId?: NodeId, lastLogIndex?: number, lastLogTerm?: number }} request
   * @returns {boolean}
   */
  _isLogUpToDate(request) {
    return request.lastLogTerm > this.lastLogTerm
      || (request.lastLogTerm === this.lastLogTerm && request.lastLogIndex >= this.lastLogIndex);
  }

  /** @param {Record<string, unknown>} request @returns {Message} */
  handleRequestPreVote(request) {
    const candidateId = request.candidateId;
    const granted = request.term >= this.currentTerm
      && request.term > 0
      && this._isLogUpToDate(request);
    return this._reply(candidateId, 'RequestPreVoteResponse', {
      term: this.currentTerm,
      preVoteTerm: request.term,
      voteGranted: granted,
    });
  }

  /** @param {Record<string, unknown>} response @returns {boolean} */
  handleRequestPreVoteResponse(response) {
    if (!this.preVoteActive || this.role === LEADER || response.preVoteTerm !== this.preVoteTerm) {
      return false;
    }
    const voter = response.voterId ?? response.from;
    if (response.voteGranted && this.peers.includes(voter)) this.preVotes.add(voter);
    if (this.preVotes.size >= this.quorumSize) {
      this.startElection();
      return true;
    }
    return false;
  }

  /** @param {Record<string, unknown>} request @returns {Message} */
  handleRequestVote(request) {
    if (request.term < this.currentTerm) {
      return this._reply(request.candidateId, 'RequestVoteResponse', {
        term: this.currentTerm,
        voteGranted: false,
      });
    }
    if (request.term > this.currentTerm) this.becomeFollower(request.term);
    const canVote = this.votedFor === null || this.votedFor === request.candidateId;
    const voteGranted = canVote && this._isLogUpToDate(request);
    if (voteGranted) {
      this.votedFor = request.candidateId;
      this.role = FOLLOWER;
      this.leaderId = null;
      this.preVoteActive = false;
      this._persist();
    }
    return this._reply(request.candidateId, 'RequestVoteResponse', {
      term: this.currentTerm,
      voteGranted,
    });
  }

  /** @param {Record<string, unknown>} response @returns {boolean} */
  handleRequestVoteResponse(response) {
    if (response.term > this.currentTerm) {
      this.becomeFollower(response.term);
      return false;
    }
    if (this.role !== CANDIDATE || response.term !== this.currentTerm
      || this.electionTerm !== this.currentTerm) {
      return false;
    }
    const voter = response.voterId ?? response.from;
    if (response.voteGranted && this.peers.includes(voter)) this.votes.add(voter);
    if (this.votes.size >= this.quorumSize) {
      this._becomeLeader();
      return true;
    }
    return false;
  }

  /**
   * @param {number} prevLogIndex
   * @param {number} prevLogTerm
   * @returns {{ success: false, conflictIndex: number, conflictTerm: number } | { success: true }}
   */
  _checkLog(prevLogIndex, prevLogTerm) {
    if (prevLogIndex < this.snapshot.lastIncludedIndex) return { success: true };
    if (prevLogIndex > this.lastLogIndex) {
      return { success: false, conflictIndex: this.lastLogIndex + 1, conflictTerm: 0 };
    }
    const localTerm = this.termAt(prevLogIndex);
    if (localTerm !== prevLogTerm) {
      let conflictIndex = prevLogIndex;
      const firstPossible = this.snapshot.lastIncludedIndex + 1;
      while (conflictIndex > firstPossible && this.termAt(conflictIndex - 1) === localTerm) {
        conflictIndex -= 1;
      }
      return { success: false, conflictIndex, conflictTerm: localTerm };
    }
    return { success: true };
  }

  /** @param {Record<string, unknown>} request @returns {Message} */
  handleAppendEntries(request) {
    const base = {
      requestId: request.requestId,
      readIndexId: request.readIndexId,
    };
    if (request.term < this.currentTerm) {
      return this._reply(request.leaderId, 'AppendEntriesResponse', {
        ...base,
        term: this.currentTerm,
        success: false,
        conflictIndex: this.lastLogIndex + 1,
        conflictTerm: 0,
        matchIndex: 0,
      });
    }
    if (request.term > this.currentTerm) this.becomeFollower(request.term, request.leaderId);
    else {
      this.role = FOLLOWER;
      this.leaderId = request.leaderId;
      this.preVoteActive = false;
      this.votes.clear();
      this.readIndices.clear();
    }

    const entries = request.entries ?? [];
    if (!Array.isArray(entries)) throw new TypeError('AppendEntries entries must be an array');
    let expectedIndex = request.prevLogIndex + 1;
    for (const entry of entries) {
      if (entry?.index !== expectedIndex) {
        throw new RangeError(`AppendEntries entries must be contiguous from index ${expectedIndex}`);
      }
      expectedIndex += 1;
    }

    const consistency = this._checkLog(request.prevLogIndex, request.prevLogTerm);
    if (!consistency.success) {
      return this._reply(request.leaderId, 'AppendEntriesResponse', {
        ...base,
        term: this.currentTerm,
        success: false,
        conflictIndex: consistency.conflictIndex,
        conflictTerm: consistency.conflictTerm,
        matchIndex: 0,
      });
    }

    let changed = false;
    for (const incoming of entries) {
      if (incoming.index <= this.snapshot.lastIncludedIndex) continue;
      const local = this.getEntry(incoming.index);
      if (local && local.term === incoming.term) continue;
      if (local) {
        this.log.length = this.logOffset(incoming.index);
        changed = true;
      }
      this.log.push(normalizeEntry(incoming, incoming.index));
      changed = true;
    }
    if (changed) this._persist();

    const lastEntryIndex = entries.length > 0
      ? entries[entries.length - 1].index
      : request.prevLogIndex;
    const newCommit = Math.min(request.leaderCommit, lastEntryIndex);
    if (newCommit > this.commitIndex) {
      this.commitIndex = newCommit;
      this._applyCommitted();
    }
    return this._reply(request.leaderId, 'AppendEntriesResponse', {
      ...base,
      term: this.currentTerm,
      success: true,
      conflictIndex: this.lastLogIndex + 1,
      conflictTerm: 0,
      matchIndex: lastEntryIndex,
    });
  }

  /** @param {NodeId} peer @param {number} requestId @returns {boolean} */
  _hasPendingAppend(peer, requestId) {
    if (requestId === undefined || requestId === null) return true;
    return this.pendingAppends.get(peer)?.some((pending) => pending.id === requestId) ?? false;
  }

  /** @param {NodeId} peer @param {number | undefined} requestId */
  _acknowledgeAppends(peer, requestId) {
    if (requestId === undefined || requestId === null) return;
    const pending = this.pendingAppends.get(peer);
    if (!pending) return;
    const remaining = pending.filter((request) => request.id > requestId);
    this.pendingAppends.set(peer, remaining);
  }

  /** @param {Record<string, unknown>} response @param {NodeId} [sender] @returns {boolean} */
  handleAppendEntriesResponse(response, sender) {
    const peer = sender ?? response.from ?? response.followerId;
    if (response.term > this.currentTerm) {
      this.becomeFollower(response.term);
      return false;
    }
    if (this.role !== LEADER || response.term !== this.currentTerm || !this.peers.includes(peer)) {
      return false;
    }

    if (response.readIndexId !== undefined && response.readIndexId !== null && response.success) {
      this._confirmReadIndex(response.readIndexId, peer);
    }

    if (response.success) {
      const match = Math.min(response.matchIndex ?? 0, this.lastLogIndex);
      if (match > 0 && this.termAt(match) === 0) return false;
      this.matchIndex.set(peer, Math.max(this.matchIndex.get(peer) ?? 0, match));
      this.nextIndex.set(peer, Math.max(this.nextIndex.get(peer) ?? 1, match + 1));
      this._acknowledgeAppends(peer, response.requestId);
      this._advanceLeaderCommit();
      if ((this.nextIndex.get(peer) ?? 1) <= this.lastLogIndex) this.sendAppendEntries(peer);
      return true;
    }

    if (!this._hasPendingAppend(peer, response.requestId)) return false;
    this._acknowledgeAppends(peer, response.requestId);
    let next = response.conflictIndex ?? Math.max(1, (this.nextIndex.get(peer) ?? 1) - 1);
    if (response.conflictTerm > 0) {
      let lastWithConflictTerm = 0;
      for (let index = Math.min(this.lastLogIndex, next - 1); index > this.snapshot.lastIncludedIndex; index -= 1) {
        if (this.termAt(index) === response.conflictTerm) {
          lastWithConflictTerm = index;
          break;
        }
      }
      if (this.snapshot.lastIncludedTerm === response.conflictTerm) {
        lastWithConflictTerm = this.snapshot.lastIncludedIndex;
      }
      if (lastWithConflictTerm > 0) next = lastWithConflictTerm + 1;
    }
    this.nextIndex.set(peer, Math.max(1, Math.min(next, this.lastLogIndex + 1)));
    this.sendAppendEntries(peer);
    return false;
  }

  /**
   * Send one bounded append or heartbeat. Normal appends optimistically advance
   * nextIndex so repeated calls can pipeline non-overlapping batches.
   * @param {NodeId} peer
   * @param {{ heartbeat?: boolean, readIndexId?: number, force?: boolean }} [options]
   * @returns {Message | null}
   */
  sendAppendEntries(peer, options = {}) {
    if (this.role !== LEADER || !this.peers.includes(peer)) return null;
    const pending = this.pendingAppends.get(peer) ?? [];
    if (!options.force && pending.length >= this.maxInflightAppends) return null;
    const next = this.nextIndex.get(peer) ?? this.lastLogIndex + 1;
    if (next <= this.snapshot.lastIncludedIndex) {
      return this.sendInstallSnapshot(peer);
    }

    const prevLogIndex = next - 1;
    const entries = options.heartbeat ? [] : this.entriesFrom(next);
    const requestId = this.nextRequestId++;
    const lastIndex = entries.length > 0 ? entries[entries.length - 1].index : prevLogIndex;
    const message = this._send(peer, 'AppendEntries', {
      term: this.currentTerm,
      leaderId: this.id,
      prevLogIndex,
      prevLogTerm: this.termAt(prevLogIndex),
      entries,
      leaderCommit: this.commitIndex,
      requestId,
      readIndexId: options.readIndexId,
    });
    pending.push({ id: requestId, prevLogIndex, lastIndex });
    this.pendingAppends.set(peer, pending);
    if (!options.heartbeat && entries.length > 0) this.nextIndex.set(peer, lastIndex + 1);
    return message;
  }

  /** Send heartbeats to every peer without appending a log entry. */
  heartbeat() {
    const messages = [];
    for (const peer of this.peers) {
      const message = this.sendAppendEntries(peer, { heartbeat: true, force: true });
      if (message) messages.push(message);
    }
    return messages;
  }

  broadcastAppendEntries() {
    const messages = [];
    for (const peer of this.peers) {
      const message = this.sendAppendEntries(peer);
      if (message) messages.push(message);
    }
    return messages;
  }

  broadcastAppend() {
    return this.broadcastAppendEntries();
  }

  _advanceLeaderCommit() {
    if (this.role !== LEADER) return;
    for (let index = this.lastLogIndex; index > this.commitIndex; index -= 1) {
      if (this.termAt(index) !== this.currentTerm) continue;
      let replicas = 1;
      for (const peer of this.peers) {
        if ((this.matchIndex.get(peer) ?? 0) >= index) replicas += 1;
      }
      if (replicas >= this.quorumSize) {
        this.commitIndex = index;
        this._applyCommitted();
        break;
      }
    }
  }

  advanceCommitIndex() {
    this._advanceLeaderCommit();
  }

  _applyCommitted() {
    while (this.lastApplied < this.commitIndex) {
      const index = this.lastApplied + 1;
      const entry = this.getEntry(index);
      if (!entry) {
        throw new RangeError(`Committed index ${index} is unavailable without a snapshot`);
      }
      this.lastApplied = index;
      this.apply(copy(entry));
    }
  }

  /**
   * Compact a committed prefix. The snapshot base is retained separately, so
   * logical log indices never change for callers.
   * @param {number} upToIndex
   * @param {unknown} snapshotData
   * @returns {Snapshot}
   */
  compactLog(upToIndex, snapshotData) {
    assertInteger(upToIndex, 'upToIndex');
    if (upToIndex <= this.snapshot.lastIncludedIndex) return copy(this.snapshot);
    if (upToIndex > this.commitIndex) {
      throw new RangeError('Cannot compact beyond commitIndex');
    }
    const term = this.termAt(upToIndex);
    if (term === 0) throw new RangeError(`Log index ${upToIndex} is not available`);
    this.log = this.log.slice(this.logOffset(upToIndex) + 1);
    this.snapshot = { lastIncludedIndex: upToIndex, lastIncludedTerm: term, data: copy(snapshotData) };
    this.pendingAppends.clear();
    for (const peer of this.peers) this.pendingAppends.set(peer, []);
    this._persist();
    return copy(this.snapshot);
  }

  /** @param {NodeId} peer @param {number} [offset] @returns {Message | null} */
  sendInstallSnapshot(peer, offset = 0) {
    if (this.role !== LEADER || !this.peers.includes(peer)) return null;
    const snapshot = this.snapshot;
    if (snapshot.lastIncludedIndex === 0) return null;
    assertInteger(offset, 'snapshot offset');
    const source = snapshot.data;
    let data = source;
    let done = true;
    if (isChunkable(source)) {
      const size = chunkSize(source);
      data = typeof source === 'string'
        ? source.slice(offset, offset + this.maxSnapshotChunkSize)
        : source.slice(offset, offset + this.maxSnapshotChunkSize);
      done = offset + chunkSize(data) >= size;
    } else if (offset > 0) {
      return null;
    }
    return this._send(peer, 'InstallSnapshot', {
      term: this.currentTerm,
      leaderId: this.id,
      lastIncludedIndex: snapshot.lastIncludedIndex,
      lastIncludedTerm: snapshot.lastIncludedTerm,
      offset,
      data: copy(data),
      done,
      requestId: this.nextRequestId++,
    });
  }

  /** @param {Record<string, unknown>} request @returns {Message} */
  handleInstallSnapshot(request) {
    const responseBase = { requestId: request.requestId };
    if (request.term < this.currentTerm) {
      return this._reply(request.leaderId, 'InstallSnapshotResponse', {
        ...responseBase,
        term: this.currentTerm,
        success: false,
        done: false,
        offset: 0,
      });
    }
    if (request.term > this.currentTerm) this.becomeFollower(request.term, request.leaderId);
    else {
      this.role = FOLLOWER;
      this.leaderId = request.leaderId;
      this.preVoteActive = false;
      this.readIndices.clear();
    }

    let data = request.data;
    if (!request.done || request.offset > 0) {
      let pending = this.pendingSnapshots.get(request.leaderId);
      if (request.offset === 0) {
        pending = {
          term: request.term,
          lastIncludedIndex: request.lastIncludedIndex,
          lastIncludedTerm: request.lastIncludedTerm,
          chunks: [],
          received: 0,
        };
        this.pendingSnapshots.set(request.leaderId, pending);
      }
      if (!pending || pending.term !== request.term
        || pending.lastIncludedIndex !== request.lastIncludedIndex
        || pending.lastIncludedTerm !== request.lastIncludedTerm
        || pending.received !== request.offset) {
        return this._reply(request.leaderId, 'InstallSnapshotResponse', {
          ...responseBase,
          term: this.currentTerm,
          success: false,
          done: false,
          offset: pending?.received ?? 0,
        });
      }
      pending.chunks.push(copy(request.data));
      pending.received += chunkSize(request.data);
      if (!request.done) {
        return this._reply(request.leaderId, 'InstallSnapshotResponse', {
          ...responseBase,
          term: this.currentTerm,
          success: true,
          done: false,
          offset: pending.received,
        });
      }
      data = joinChunks(pending.chunks);
      this.pendingSnapshots.delete(request.leaderId);
    }

    const index = request.lastIncludedIndex;
    const term = request.lastIncludedTerm;
    if (index <= this.snapshot.lastIncludedIndex) {
      return this._reply(request.leaderId, 'InstallSnapshotResponse', {
        ...responseBase,
        term: this.currentTerm,
        success: true,
        done: true,
        offset: chunkSize(request.data),
        matchIndex: this.snapshot.lastIncludedIndex,
      });
    }

    const retainSuffix = this.termAt(index) === term;
    this.log = retainSuffix ? this.log.slice(this.logOffset(index) + 1) : [];
    this.snapshot = { lastIncludedIndex: index, lastIncludedTerm: term, data: copy(data) };
    this.commitIndex = Math.max(this.commitIndex, index);
    const shouldApply = index > this.lastApplied;
    this.lastApplied = Math.max(this.lastApplied, index);
    this._persist();
    if (shouldApply) {
      this.apply({
        type: 'SNAPSHOT',
        index,
        term,
        command: copy(data),
        data: copy(data),
        snapshot: copy(data),
      });
    }
    return this._reply(request.leaderId, 'InstallSnapshotResponse', {
      ...responseBase,
      term: this.currentTerm,
      success: true,
      done: true,
      offset: request.offset + chunkSize(request.data),
      matchIndex: index,
    });
  }

  /** @param {Record<string, unknown>} response @param {NodeId} [sender] @returns {boolean} */
  handleInstallSnapshotResponse(response, sender) {
    const peer = sender ?? response.from ?? response.followerId;
    if (response.term > this.currentTerm) {
      this.becomeFollower(response.term);
      return false;
    }
    if (this.role !== LEADER || response.term !== this.currentTerm || !this.peers.includes(peer)) {
      return false;
    }
    if (!response.success) {
      if (response.offset === 0) this.sendInstallSnapshot(peer, 0);
      return false;
    }
    if (!response.done) {
      this.sendInstallSnapshot(peer, response.offset ?? 0);
      return true;
    }
    const match = response.matchIndex ?? this.snapshot.lastIncludedIndex;
    this.matchIndex.set(peer, Math.max(this.matchIndex.get(peer) ?? 0, match));
    this.nextIndex.set(peer, Math.max(this.nextIndex.get(peer) ?? 1, match + 1));
    this._advanceLeaderCommit();
    if ((this.nextIndex.get(peer) ?? 1) <= this.lastLogIndex) this.sendAppendEntries(peer);
    return true;
  }

  /**
   * Start a ReadIndex quorum check. ok becomes true only after a current-term
   * entry is committed, a quorum confirms this leadership, and the read index
   * has been applied locally.
   */
  readIndex() {
    if (this.role !== LEADER) {
      return { ok: false, confirmed: false, id: null, readIndex: null, term: this.currentTerm, leaderId: this.leaderId };
    }
    const id = this.nextReadId++;
    this.readIndices.set(id, {
      id,
      index: this.commitIndex,
      term: this.currentTerm,
      voters: new Set([this.id]),
      confirmed: this.peers.length === 0,
    });
    for (const peer of this.peers) {
      this.sendAppendEntries(peer, { heartbeat: true, readIndexId: id, force: true });
    }
    return this.getReadIndexStatus(id);
  }

  /** @param {number} id @param {NodeId} peer */
  _confirmReadIndex(id, peer) {
    const read = this.readIndices.get(id);
    if (!read || read.term !== this.currentTerm || this.role !== LEADER) return;
    read.voters.add(peer);
    read.confirmed = read.voters.size >= this.quorumSize;
  }

  /** @param {number} id */
  getReadIndexStatus(id) {
    const read = this.readIndices.get(id);
    if (!read || this.role !== LEADER) {
      return { ok: false, confirmed: false, id, readIndex: null, term: this.currentTerm, leaderId: this.leaderId };
    }
    const currentTermCommitted = this.commitIndex >= read.index
      && this.termAt(this.commitIndex) === this.currentTerm;
    return {
      ok: read.confirmed && currentTermCommitted && this.lastApplied >= read.index,
      confirmed: read.confirmed,
      id,
      readIndex: read.index,
      term: read.term,
      leaderId: this.id,
    };
  }

  /** @param {number} id @returns {boolean} */
  isReadIndexReady(id) {
    return this.getReadIndexStatus(id).ok;
  }

  /** @param {number} id */
  takeReadIndex(id) {
    const status = this.getReadIndexStatus(id);
    this.readIndices.delete(id);
    return status;
  }

  /** Dispatch a message descriptor and return its response descriptor, if any. */
  receive(message) {
    const payload = { ...message.payload, from: message.payload.from ?? message.from };
    switch (message.type) {
      case 'RequestPreVote':
      case 'PreVote':
        return this.handleRequestPreVote(payload);
      case 'RequestPreVoteResponse':
      case 'PreVoteResponse':
        return this.handleRequestPreVoteResponse(payload);
      case 'RequestVote':
        return this.handleRequestVote(payload);
      case 'RequestVoteResponse':
        return this.handleRequestVoteResponse(payload);
      case 'AppendEntries':
        return this.handleAppendEntries(payload);
      case 'AppendEntriesResponse':
        return this.handleAppendEntriesResponse(payload, message.from);
      case 'InstallSnapshot':
        return this.handleInstallSnapshot(payload);
      case 'InstallSnapshotResponse':
        return this.handleInstallSnapshotResponse(payload, message.from);
      default:
        throw new TypeError(`Unknown Raft RPC type: ${message.type}`);
    }
  }

  handleMessage(message) {
    return this.receive(message);
  }
}

export default RaftNode;
