# Task 16: Deterministic Discrete-Event Raft Network Simulator (`src/raft/simulator.mjs`)

Read `ARCHITECTURE.md`, `src/raft/raft.mjs`, and `package.json` first.

Implement a deterministic discrete-event simulation harness in `src/raft/simulator.mjs`:

## Requirements
- **Seeded PRNG** (`Mulberry32` or `Xoshiro128**`): exact same seed reproduces exact same event trace, message order, election outcomes, and logs.
- **Min-Heap Event Queue**:
  - Schedules logical timer ticks (`election`, `heartbeat`, `client_op`, `fault`), RPC message deliveries, and node restarts using virtual simulation time (zero `setTimeout` — runs thousands of simulated seconds in milliseconds!).
- **Fault-Injecting Network**:
  - Configurable `minLatencyMs`, `maxLatencyMs`, `dropRate`, `duplicateRate`, `reorderProbability`.
  - Dynamic **symmetric & asymmetric partitions**: `partition(groupA, groupB)`, `isolate(nodeId)`, `dropLink(from, to)`, `healAll()`.
  - **Node crash/restart**: `crashNode(id)` (halts node, drops in-flight volatile state, preserves `persistedState`), `restartNode(id)` (rehydrates node from `persistedState` + snapshot).
- **Cluster Driver & History Recorder**:
  - Connects 3/5/7/N `RaftNode` instances to a deterministic KV state machine (`put`, `get`, `cas`, `delete`).
  - Records client operation history `{ opId, clientId, type, key, arg, invokeTime, completeTime, result, ok }` for linearizability checking.
  - Verifies continuous **Raft Safety Invariants** after every step:
    - Election Safety (at most 1 leader per term).
    - Log Matching (same index & term implies identical prefix).
    - State Machine Safety (no two nodes apply different commands at the same index).
    - Leader Completeness (committed entry present in every future leader's log).
  - Detailed trace exporter (`formatTrace(limit)`).
- `tests/raft-simulator.test.mjs`:
  - Determinism test: running seed `12345` twice produces byte-identical event traces & final state.
  - Leader election convergence under clean 3-node and 5-node clusters.
  - Minority partition vs majority partition (majority continues committing; minority cannot commit stale writes).
  - Asymmetric partition (`A -> B` allowed, `B -> A` dropped) + healing convergence.
  - Crash & restart preserving committed entries + snapshot catchup for long-down follower.
  - High packet drop (20%) + duplication (15%) + reordering still preserves all 4 Raft safety invariants.

Run `node --test tests/raft-simulator.test.mjs` and ensure exit code 0.
