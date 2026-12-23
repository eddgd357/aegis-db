import test from 'node:test';
import assert from 'node:assert/strict';

import RaftNode, {
  FOLLOWER,
  CANDIDATE,
  LEADER,
  EntryType,
} from '../src/raft/raft.mjs';

/** @param {number[]} terms @param {unknown[]} [commands] */
function entries(terms, commands = []) {
  return terms.map((term, index) => ({
    term,
    index: index + 1,
    type: 'COMMAND',
    command: commands[index] ?? `command-${index + 1}`,
  }));
}

/** @param {string} id @param {number[]} terms @param {object} [options] */
function nodeWithLog(id, terms, options = {}) {
  return new RaftNode({
    id,
    peers: options.peers ?? [],
    persistedState: {
      currentTerm: options.currentTerm ?? terms.at(-1) ?? 0,
      votedFor: options.votedFor ?? null,
      log: entries(terms),
      snapshot: options.snapshot ?? null,
    },
    ...options,
  });
}

/** @param {string} id @param {string[]} peers @param {number[]} terms @param {number} currentTerm @param {object} [options] */
function leaderWithLog(id, peers, terms, currentTerm, options = {}) {
  const messages = [];
  const node = nodeWithLog(id, terms, {
    ...options,
    peers,
    currentTerm,
    votedFor: id,
    send: (message) => messages.push(message),
  });
  node.role = LEADER;
  node.leaderId = id;
  for (const peer of peers) {
    node.nextIndex.set(peer, node.lastLogIndex + 1);
    node.matchIndex.set(peer, 0);
    node.pendingAppends.set(peer, []);
  }
  return { node, messages };
}

class Cluster {
  constructor(ids, options = {}) {
    this.messages = [];
    this.applied = new Map(ids.map((id) => [id, []]));
    this.persisted = new Map();
    this.nodes = new Map();
    for (const id of ids) {
      const node = new RaftNode({
        id,
        peers: ids.filter((peer) => peer !== id),
        send: (message) => this.messages.push(structuredClone(message)),
        persist: (state) => this.persisted.set(id, structuredClone(state)),
        apply: (entry) => this.applied.get(id).push(structuredClone(entry)),
        ...options[id],
      });
      this.nodes.set(id, node);
    }
  }

  flush(limit = 1000) {
    let delivered = 0;
    while (this.messages.length > 0) {
      assert.ok(delivered++ < limit, 'message delivery did not quiesce');
      const message = this.messages.shift();
      this.nodes.get(message.to).receive(message);
    }
    return delivered;
  }
}

test('snapshot base provides transparent logical indexing and isolated persisted state', () => {
  const snapshot = { lastIncludedIndex: 3, lastIncludedTerm: 2, data: { value: 9 } };
  const restoredLog = [
    { term: 2, index: 4, type: 'COMMAND', command: 'four' },
    { term: 3, index: 5, type: 'NOOP', command: null },
  ];
  const node = new RaftNode({
    id: 'a',
    persistedState: { currentTerm: 3, votedFor: 'b', log: restoredLog, snapshot },
  });
  assert.equal(node.role, FOLLOWER);
  assert.equal(node.state, FOLLOWER);
  assert.equal(node.lastLogIndex, 5);
  assert.equal(node.lastLogTerm, 3);
  assert.equal(node.termAt(3), 2);
  assert.equal(node.logOffset(4), 0);
  assert.equal(node.getEntry(4).command, 'four');
  assert.equal(node.getEntry(3), null);
  assert.deepEqual(node.entriesFrom(1).map((entry) => entry.index), [4, 5]);
  assert.deepEqual(node.persistedState, {
    currentTerm: 3,
    votedFor: 'b',
    log: restoredLog,
    snapshot,
  });

  restoredLog[0].command = 'mutated';
  snapshot.data.value = 100;
  assert.equal(node.getEntry(4).command, 'four');
  assert.equal(node.snapshot.data.value, 9);
  const exported = node.persistedState;
  exported.log[0].command = 'also-mutated';
  assert.equal(node.getEntry(4).command, 'four');
  assert.equal(node.getEntry(6), null);
});

test('persistent callback captures elections, votes, log changes, and restart vote safety', () => {
  const writes = [];
  const node = new RaftNode({
    id: 'a',
    peers: ['b', 'c'],
    send: () => {},
    persist: (state, id) => writes.push({ id, state }),
  });
  node.startElection();
  assert.equal(writes.at(-1).id, 'a');
  assert.equal(writes.at(-1).state.currentTerm, 1);
  assert.equal(writes.at(-1).state.votedFor, 'a');

  const request = { term: 2, candidateId: 'b', lastLogIndex: 0, lastLogTerm: 0 };
  node.handleRequestVote(request);
  const restarted = new RaftNode({ id: 'a', peers: ['b', 'c'], persistedState: node.persistedState });
  const duplicate = restarted.handleRequestVote({ ...request, candidateId: 'c' });
  assert.equal(duplicate.payload.voteGranted, false);
  const repeated = restarted.handleRequestVote(request);
  assert.equal(repeated.payload.voteGranted, true);
  assert.equal(restarted.currentTerm, 2);
});

test('isolated pre-vote rounds never inflate the persistent term', () => {
  const messages = [];
  const node = new RaftNode({ id: 'a', peers: ['b', 'c'], send: (message) => messages.push(message) });
  for (let round = 0; round < 5; round += 1) {
    assert.equal(node.electionTimeout(), true);
    assert.equal(node.currentTerm, 0);
    assert.equal(node.votedFor, null);
    assert.equal(node.role, FOLLOWER);
  }
  assert.equal(messages.length, 10);
  assert.ok(messages.every((message) => message.type === 'RequestPreVote'));
  assert.deepEqual(messages[0], {
    from: 'a',
    to: 'b',
    type: 'RequestPreVote',
    payload: { term: 1, candidateId: 'a', lastLogIndex: 0, lastLogTerm: 0 },
  });
});

test('pre-vote checks log freshness and never changes receiver term or vote', () => {
  const node = nodeWithLog('b', [1, 2]);
  const stale = node.handleRequestPreVote({
    term: 8,
    candidateId: 'a',
    lastLogIndex: 1,
    lastLogTerm: 2,
  });
  assert.equal(stale.payload.voteGranted, false);
  assert.equal(node.currentTerm, 2);
  assert.equal(node.votedFor, null);

  const fresh = node.receive({
    from: 'a',
    to: 'b',
    type: 'RequestPreVote',
    payload: { term: 8, candidateId: 'a', lastLogIndex: 2, lastLogTerm: 2 },
  });
  assert.equal(fresh.payload.voteGranted, true);
  assert.equal(node.currentTerm, 2);
  assert.equal(node.votedFor, null);
});

test('a pre-vote quorum leads to one real term increment and a replicated election NOOP', () => {
  const cluster = new Cluster(['a', 'b', 'c']);
  const leader = cluster.nodes.get('a');
  leader.electionTimeout();
  cluster.flush();

  assert.equal(leader.role, LEADER);
  assert.equal(leader.currentTerm, 1);
  assert.equal(leader.leaderId, 'a');
  assert.equal(leader.lastLogIndex, 1);
  assert.deepEqual(leader.log[0], { term: 1, index: 1, type: EntryType.NOOP, command: null });
  assert.equal(leader.commitIndex, 1);
  assert.equal(leader.lastApplied, 1);
  for (const node of cluster.nodes.values()) {
    assert.equal(node.lastLogIndex, 1);
    assert.equal(node.log[0].type, EntryType.NOOP);
  }
  leader.heartbeat();
  cluster.flush();
  for (const node of cluster.nodes.values()) {
    assert.equal(node.commitIndex, 1);
    assert.equal(node.lastApplied, 1);
    assert.deepEqual(cluster.applied.get(node.id).map((entry) => entry.index), [1]);
  }
});

test('split votes leave every candidate without a majority until a later election', () => {
  const nodes = ['a', 'b', 'c', 'd'].map((id) => new RaftNode({ id, peers: ['a', 'b', 'c', 'd'].filter((p) => p !== id) }));
  const [a, b] = nodes;
  a.startElection();
  b.startElection();
  assert.equal(a.currentTerm, 1);
  assert.equal(b.currentTerm, 1);
  a.handleRequestVoteResponse({ from: 'c', term: 1, voteGranted: true });
  b.handleRequestVoteResponse({ from: 'd', term: 1, voteGranted: true });
  assert.equal(a.role, CANDIDATE);
  assert.equal(b.role, CANDIDATE);
  assert.equal(a.votes.size, 2);
  assert.equal(b.votes.size, 2);

  a.startElection();
  a.handleRequestVoteResponse({ from: 'b', term: 2, voteGranted: true });
  a.handleRequestVoteResponse({ from: 'c', term: 2, voteGranted: true });
  assert.equal(a.role, LEADER);
  assert.equal(a.currentTerm, 2);
  assert.equal(a.log.at(-1).type, EntryType.NOOP);
});

test('RequestVote enforces stale terms, one vote per term, and higher-term step down', () => {
  const node = new RaftNode({ id: 'b', peers: ['a', 'c'] });
  node.currentTerm = 4;
  node.votedFor = 'a';
  let response = node.handleRequestVote({ term: 3, candidateId: 'c', lastLogIndex: 0, lastLogTerm: 0 });
  assert.equal(response.payload.voteGranted, false);
  assert.equal(response.payload.term, 4);

  response = node.handleRequestVote({ term: 4, candidateId: 'c', lastLogIndex: 0, lastLogTerm: 0 });
  assert.equal(response.payload.voteGranted, false);
  assert.equal(node.votedFor, 'a');

  response = node.handleRequestVote({ term: 5, candidateId: 'c', lastLogIndex: 0, lastLogTerm: 0 });
  assert.equal(response.payload.voteGranted, true);
  assert.equal(node.currentTerm, 5);
  assert.equal(node.votedFor, 'c');
  assert.equal(node.role, FOLLOWER);

  const leader = leaderWithLog('a', ['b', 'c'], [1], 1).node;
  leader.handleRequestVoteResponse({ from: 'b', term: 7, voteGranted: false });
  assert.equal(leader.role, FOLLOWER);
  assert.equal(leader.currentTerm, 7);
  assert.equal(leader.votedFor, null);
});

test('strict section 5.4.1 up-to-date check rejects shorter and older logs', () => {
  const voter = nodeWithLog('v', [1, 2, 2]);
  const base = { term: 3, candidateId: 'candidate' };
  assert.equal(voter.handleRequestVote({ ...base, lastLogIndex: 2, lastLogTerm: 2 }).payload.voteGranted, false);
  assert.equal(voter.votedFor, null);
  assert.equal(voter.handleRequestVote({ ...base, lastLogIndex: 10, lastLogTerm: 1 }).payload.voteGranted, false);
  assert.equal(voter.votedFor, null);
  assert.equal(voter.handleRequestVote({ ...base, lastLogIndex: 3, lastLogTerm: 2 }).payload.voteGranted, true);
  assert.equal(voter.votedFor, 'candidate');

  const other = nodeWithLog('v', [1, 2, 2]);
  assert.equal(other.handleRequestVote({ ...base, lastLogIndex: 1, lastLogTerm: 3 }).payload.voteGranted, true);
});

test('higher-term AppendEntries converts candidates and stale heartbeats are rejected', () => {
  const candidate = new RaftNode({ id: 'b', peers: ['a', 'c'] });
  candidate.startElection();
  const response = candidate.handleAppendEntries({
    term: 3,
    leaderId: 'a',
    prevLogIndex: 0,
    prevLogTerm: 0,
    entries: [],
    leaderCommit: 0,
  });
  assert.equal(response.payload.success, true);
  assert.equal(candidate.role, FOLLOWER);
  assert.equal(candidate.currentTerm, 3);
  assert.equal(candidate.leaderId, 'a');

  const stale = candidate.handleAppendEntries({
    term: 2,
    leaderId: 'c',
    prevLogIndex: 0,
    prevLogTerm: 0,
    entries: [],
    leaderCommit: 0,
  });
  assert.equal(stale.payload.success, false);
  assert.equal(stale.payload.term, 3);
  assert.equal(candidate.leaderId, 'a');
});

test('AppendEntries truncates conflicts and duplicate heartbeats never duplicate applies', () => {
  const applied = [];
  const follower = nodeWithLog('f', [1, 2, 2], { apply: (entry) => applied.push(entry) });
  const request = {
    term: 3,
    leaderId: 'l',
    prevLogIndex: 1,
    prevLogTerm: 1,
    entries: [
      { term: 3, index: 2, type: 'COMMAND', command: 'replacement' },
      { term: 3, index: 3, type: 'COMMAND', command: 'new' },
    ],
    leaderCommit: 3,
  };
  const response = follower.handleAppendEntries(request);
  assert.equal(response.payload.success, true);
  assert.equal(response.payload.matchIndex, 3);
  assert.deepEqual(follower.log.map((entry) => entry.term), [1, 3, 3]);
  assert.equal(follower.getEntry(2).command, 'replacement');
  assert.equal(follower.commitIndex, 3);
  assert.deepEqual(applied.map((entry) => entry.index), [1, 2, 3]);

  follower.handleAppendEntries(request);
  follower.handleAppendEntries({ ...request, entries: [], prevLogIndex: 3, prevLogTerm: 3 });
  assert.deepEqual(applied.map((entry) => entry.index), [1, 2, 3]);
});

test('fast conflict term/index backtracking repairs deeply divergent logs', () => {
  const leaderTerms = [1, 1, 1, 4, 4, 5, 5, 6, 6, 6];
  const followerTerms = [1, 1, 1, 2, 2, 2, 3, 3];
  const { node: leader, messages } = leaderWithLog('l', ['f'], leaderTerms, 6);
  const follower = nodeWithLog('f', followerTerms);
  leader.nextIndex.set('f', 11);

  const conflicts = [];
  let rounds = 0;
  while (follower.log.map((entry) => entry.term).join() !== leaderTerms.join()) {
    assert.ok(++rounds < 10);
    const request = messages.at(-1)?.type === 'AppendEntries'
      ? messages.at(-1)
      : leader.sendAppendEntries('f');
    const response = follower.handleAppendEntries(request.payload);
    if (!response.payload.success) {
      conflicts.push([response.payload.conflictTerm, response.payload.conflictIndex]);
    }
    leader.handleAppendEntriesResponse(response.payload, 'f');
  }
  assert.deepEqual(conflicts, [[0, 9], [3, 7], [2, 4]]);
  assert.equal(rounds, 4);
  assert.deepEqual(follower.log, leader.log);
  assert.equal(leader.nextIndex.get('f'), 11);
});

test('figure-8 safety: a leader never directly commits an old-term entry', () => {
  const applied = [];
  const { node: leader } = leaderWithLog('a', ['b', 'c'], [2], 4, {
    apply: (entry) => applied.push(entry),
  });
  leader.matchIndex.set('b', 1);
  leader.matchIndex.set('c', 0);
  leader.advanceCommitIndex();
  assert.equal(leader.commitIndex, 0);
  leader.handleAppendEntriesResponse({ term: 4, success: true, matchIndex: 1 }, 'b');
  assert.equal(leader.commitIndex, 0);
  assert.deepEqual(applied, []);

  const proposal = leader.propose('current-term');
  assert.deepEqual(proposal, { ok: true, index: 2, term: 4, leaderId: 'a' });
  leader.handleAppendEntriesResponse({ term: 4, success: true, matchIndex: 2 }, 'b');
  assert.equal(leader.commitIndex, 2);
  assert.deepEqual(applied.map((entry) => entry.index), [1, 2]);
});

test('only a current leader accepts proposals and single-node proposals commit immediately', () => {
  const follower = new RaftNode({ id: 'f' });
  assert.deepEqual(follower.propose('x'), { ok: false, index: null, term: 0, leaderId: null });

  const applied = [];
  const single = new RaftNode({ id: 's', apply: (entry) => applied.push(entry) });
  single.startElection();
  assert.equal(single.role, LEADER);
  assert.equal(single.commitIndex, 1);
  const result = single.propose({ op: 'put', key: 'x', value: 1 });
  assert.deepEqual(result, { ok: true, index: 2, term: 1, leaderId: 's' });
  assert.equal(single.commitIndex, 2);
  assert.deepEqual(applied.map((entry) => [entry.index, entry.type]), [[1, 'NOOP'], [2, 'COMMAND']]);
  const config = single.proposeConfig({ add: 't' });
  assert.equal(config.ok, true);
  assert.equal(single.getEntry(config.index).type, 'CONFIG');
});

test('bounded batches pipeline without overlap and honor inflight limits', () => {
  const { node: leader, messages } = leaderWithLog(
    'l',
    ['f'],
    [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    1,
    { maxEntriesPerAppend: 3, maxInflightAppends: 2 },
  );
  leader.nextIndex.set('f', 1);
  leader.sendAppendEntries('f');
  leader.sendAppendEntries('f');
  assert.deepEqual(messages.map((message) => message.payload.entries.map((entry) => entry.index)), [
    [1, 2, 3],
    [4, 5, 6],
  ]);
  assert.equal(leader.nextIndex.get('f'), 7);
  assert.equal(leader.sendAppendEntries('f'), null);

  const requestId = messages[0].payload.requestId;
  leader.handleAppendEntriesResponse({ term: 1, success: true, matchIndex: 3, requestId }, 'f');
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[2].payload.entries.map((entry) => entry.index), [7, 8, 9]);
});

test('log compaction preserves suffix indexing and survives restart', () => {
  const writes = [];
  const node = nodeWithLog('n', [1, 1, 2, 3, 3], {
    persist: (state) => writes.push(state),
  });
  node.commitIndex = 4;
  node.lastApplied = 4;
  const snapshot = node.compactLog(3, { state: 'through-three' });
  assert.deepEqual(snapshot, { lastIncludedIndex: 3, lastIncludedTerm: 2, data: { state: 'through-three' } });
  assert.deepEqual(node.log.map((entry) => entry.index), [4, 5]);
  assert.equal(node.termAt(3), 2);
  assert.equal(node.getEntry(4).term, 3);
  assert.deepEqual(node.entriesFrom(2).map((entry) => entry.index), [4, 5]);
  assert.equal(node.persistedState.snapshot.lastIncludedIndex, 3);
  assert.throws(() => node.compactLog(5, null), /beyond commitIndex/);

  const restarted = new RaftNode({ id: 'n', persistedState: writes.at(-1) });
  assert.equal(restarted.lastLogIndex, 5);
  assert.equal(restarted.lastLogTerm, 3);
  assert.equal(restarted.termAt(3), 2);
  assert.equal(restarted.commitIndex, 3);
  assert.equal(restarted.lastApplied, 3);
  assert.equal(restarted.compactLog(2, 'ignored').lastIncludedIndex, 3);
});

test('InstallSnapshot replaces divergent logs, applies once, and retains matching suffixes', () => {
  const applied = [];
  const follower = nodeWithLog('f', [1, 3, 9, 9], { currentTerm: 3, apply: (entry) => applied.push(entry) });
  const request = {
    term: 5,
    leaderId: 'l',
    lastIncludedIndex: 2,
    lastIncludedTerm: 2,
    offset: 0,
    data: { x: 1 },
    done: true,
  };
  const response = follower.handleInstallSnapshot(request);
  assert.equal(response.payload.success, true);
  assert.equal(response.payload.matchIndex, 2);
  assert.deepEqual(follower.log.map((entry) => entry.index), []);
  assert.equal(follower.snapshot.data.x, 1);
  assert.equal(follower.commitIndex, 2);
  assert.equal(follower.lastApplied, 2);
  assert.deepEqual(applied, [{
    type: 'SNAPSHOT', index: 2, term: 2, command: { x: 1 }, data: { x: 1 }, snapshot: { x: 1 },
  }]);

  follower.handleInstallSnapshot(request);
  assert.equal(applied.length, 1);

  follower.log = [
    { term: 5, index: 3, type: 'COMMAND', command: 'three' },
    { term: 5, index: 4, type: 'COMMAND', command: 'four' },
  ];
  follower.handleInstallSnapshot({
    ...request,
    lastIncludedIndex: 3,
    lastIncludedTerm: 5,
    data: 'new-base',
  });
  assert.deepEqual(follower.log.map((entry) => entry.index), [4]);
  assert.equal(follower.termAt(3), 5);
  assert.equal(applied.length, 2);
});

test('leader sends compacted snapshots and then resumes normal suffix replication', () => {
  const { node: leader, messages } = leaderWithLog('l', ['f'], [1, 2, 3, 3], 3);
  leader.commitIndex = 4;
  leader.lastApplied = 4;
  leader.compactLog(2, 'snapshot-data');
  leader.nextIndex.set('f', 1);
  const applied = [];
  const follower = new RaftNode({ id: 'f', apply: (entry) => applied.push(entry) });

  const snapshotMessage = leader.sendAppendEntries('f');
  assert.equal(snapshotMessage.type, 'InstallSnapshot');
  const snapshotResponse = follower.handleInstallSnapshot(snapshotMessage.payload);
  leader.handleInstallSnapshotResponse(snapshotResponse.payload, 'f');
  const append = messages.at(-1);
  assert.equal(append.type, 'AppendEntries');
  assert.deepEqual(append.payload.entries.map((entry) => entry.index), [3, 4]);
  const appendResponse = follower.handleAppendEntries(append.payload);
  assert.equal(appendResponse.payload.success, true);
  assert.deepEqual(follower.log, leader.log);
  assert.equal(applied.length, 3);
  assert.deepEqual(applied.map((entry) => entry.type), ['SNAPSHOT', 'COMMAND', 'COMMAND']);
});

test('chunked InstallSnapshot preserves bytes and resumes from acknowledged offsets', () => {
  const bytes = Uint8Array.from({ length: 19 }, (_, index) => index + 1);
  const { node: leader, messages } = leaderWithLog('l', ['f'], [1], 1, { maxSnapshotChunkSize: 5 });
  leader.commitIndex = 1;
  leader.lastApplied = 1;
  leader.compactLog(1, bytes);
  leader.nextIndex.set('f', 1);
  const follower = new RaftNode({ id: 'f' });

  let message = leader.sendAppendEntries('f');
  const offsets = [];
  while (message.type === 'InstallSnapshot') {
    offsets.push([message.payload.offset, message.payload.data.length, message.payload.done]);
    const response = follower.handleInstallSnapshot(message.payload);
    leader.handleInstallSnapshotResponse(response.payload, 'f');
    if (response.payload.done) break;
    message = messages.at(-1);
  }
  assert.deepEqual(offsets, [[0, 5, false], [5, 5, false], [10, 5, false], [15, 4, true]]);
  assert.deepEqual(follower.snapshot.data, bytes);
  assert.equal(follower.lastApplied, 1);

  const outOfOrder = follower.handleInstallSnapshot({
    term: 1,
    leaderId: 'l',
    lastIncludedIndex: 2,
    lastIncludedTerm: 1,
    offset: 4,
    data: Uint8Array.of(1),
    done: false,
  });
  assert.equal(outOfOrder.payload.success, false);
  assert.equal(outOfOrder.payload.offset, 0);
});

test('ReadIndex requires one quorum heartbeat and never writes a log entry', () => {
  const applied = [];
  const { node: leader, messages } = leaderWithLog('a', ['b', 'c'], [2], 2, {
    apply: (entry) => applied.push(entry),
  });
  leader.commitIndex = 1;
  leader.lastApplied = 1;
  const read = leader.readIndex();
  assert.equal(read.ok, false);
  assert.equal(read.confirmed, false);
  assert.equal(read.readIndex, 1);
  assert.equal(leader.log.length, 1);
  assert.equal(messages.length, 2);
  assert.ok(messages.every((message) => message.payload.entries.length === 0));
  assert.ok(messages.every((message) => message.payload.readIndexId === read.id));

  const follower = nodeWithLog('b', [2]);
  const first = follower.handleAppendEntries(messages[0].payload);
  leader.handleAppendEntriesResponse(first.payload, 'b');
  assert.equal(leader.isReadIndexReady(read.id), true);
  assert.equal(leader.getReadIndexStatus(read.id).readIndex, 1);
  assert.equal(leader.log.length, 1);
  assert.deepEqual(applied, []);
  assert.deepEqual(leader.takeReadIndex(read.id), {
    ok: true, confirmed: true, id: read.id, readIndex: 1, term: 2, leaderId: 'a',
  });
  assert.equal(leader.isReadIndexReady(read.id), false);
});

test('ReadIndex waits for current-term commitment and does not count duplicate voters', () => {
  const { node: leader } = leaderWithLog('a', ['b', 'c', 'd'], [1], 2);
  const read = leader.readIndex();
  const response = { term: 2, success: true, matchIndex: 1, readIndexId: read.id };
  leader.handleAppendEntriesResponse(response, 'b');
  leader.handleAppendEntriesResponse(response, 'b');
  assert.equal(leader.getReadIndexStatus(read.id).confirmed, false);
  leader.handleAppendEntriesResponse(response, 'c');
  const status = leader.getReadIndexStatus(read.id);
  assert.equal(status.confirmed, true);
  assert.equal(status.ok, false);

  leader.log.push({ term: 2, index: 2, type: 'NOOP', command: null });
  leader.commitIndex = 2;
  leader.lastApplied = 2;
  assert.equal(leader.isReadIndexReady(read.id), true);
});

test('single-node ReadIndex is immediately linearizable and stale leaders fail reads', () => {
  const node = new RaftNode({ id: 'only' });
  assert.equal(node.readIndex().ok, false);
  node.startElection();
  const read = node.readIndex();
  assert.deepEqual(read, { ok: true, confirmed: true, id: 1, readIndex: 1, term: 1, leaderId: 'only' });
  node.becomeFollower(2);
  assert.equal(node.getReadIndexStatus(read.id).ok, false);
});

test('higher-term replication and snapshot responses force leaders to step down', () => {
  for (const method of ['handleAppendEntriesResponse', 'handleInstallSnapshotResponse']) {
    const { node } = leaderWithLog('a', ['b', 'c'], [1], 1);
    node[method]({ term: 9, success: false }, 'b');
    assert.equal(node.role, FOLLOWER);
    assert.equal(node.currentTerm, 9);
    assert.equal(node.votedFor, null);
  }
});

test('election and pre-vote ballots ignore duplicates and nodes outside the cluster', () => {
  const node = new RaftNode({ id: 'a', peers: ['b', 'c', 'd'] });
  node.startPreVote();
  for (const from of ['outside', 'outside', 'b', 'b']) {
    node.handleRequestPreVoteResponse({ from, preVoteTerm: 1, term: 0, voteGranted: true });
  }
  assert.equal(node.preVoteActive, true);
  assert.equal(node.currentTerm, 0);
  node.handleRequestPreVoteResponse({ from: 'c', preVoteTerm: 1, term: 0, voteGranted: true });
  assert.equal(node.role, CANDIDATE);
  assert.equal(node.currentTerm, 1);

  for (const from of ['outside', 'outside', 'b', 'b']) {
    node.handleRequestVoteResponse({ from, term: 1, voteGranted: true });
  }
  assert.equal(node.role, CANDIDATE);
  node.handleRequestVoteResponse({ from: 'c', term: 1, voteGranted: true });
  assert.equal(node.role, LEADER);
});
