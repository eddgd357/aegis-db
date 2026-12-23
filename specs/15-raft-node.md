# Task 15: Raft Consensus State Machine (`src/raft/raft.mjs`)

Read `ARCHITECTURE.md` and `package.json` first.

Implement a clean, pure, deterministic Raft consensus protocol state machine in `src/raft/raft.mjs` (decoupled from actual sockets/timers so it can drive both the deterministic chaos simulator and multi-Raft KV):

## Requirements
- **Node Roles**: `FOLLOWER`, `CANDIDATE`, `LEADER`.
- **Log & Persistence Interface**:
  - Log entries: `{ term, index, type: 'COMMAND' | 'NOOP' | 'CONFIG', command }`.
  - Supports snapshot base (`lastIncludedIndex`, `lastIncludedTerm`) and transparent logical index <-> array offset mapping.
  - Exposes `persistedState` (`currentTerm`, `votedFor`, `log`, `snapshot`) with injectable persistence callback for crash/restart testing.
- **RPC Handlers & Senders** (emits outbound message descriptors `{ from, to, type, payload }` via callback):
  - **Pre-Vote** extension (prevents disruptive partitioned nodes from bumping cluster terms!).
  - `RequestVote` / `RequestVoteResponse` (strict Raft §5.4.1 log up-to-date check).
  - `AppendEntries` / `AppendEntriesResponse` (heartbeat, consistency check, fast conflict term/index backtracking §5.3).
  - `InstallSnapshot` / `InstallSnapshotResponse` (when follower falls behind compacted log).
- **Leader Features**:
  - Appends `NOOP` entry on election (§5.4.2 commit rule: only commit entries from current term!).
  - `propose(command)` returning `{ ok, index, term, leaderId }`.
  - **ReadIndex** support (leader confirms quorum heartbeat before serving linearizable reads without writing a log entry).
  - `compactLog(upToIndex, snapshotData)` trimming log prefix cleanly.
  - **Log replication flow control**: `nextIndex`, `matchIndex`, pipelined/bounded batch `maxEntriesPerAppend`.
- **State Machine Apply Queue**:
  - Emits ordered `apply(entry)` callbacks strictly once per committed index (`lastApplied` -> `commitIndex`) and snapshot installs.
- `tests/raft-node.test.mjs`:
  - Election term rules, split-vote handling, Pre-Vote preventing term inflation from isolated node.
  - Log up-to-date check rejecting stale candidates.
  - Fast conflict backtracking on deep divergent logs.
  - §5.4.2 figure-8 safety check (leader does NOT directly commit old-term entry until a current-term entry is replicated on a majority).
  - Snapshot installation + log compaction + `ReadIndex` quorum confirmation.

Run `node --test tests/raft-node.test.mjs` and ensure exit code 0.
