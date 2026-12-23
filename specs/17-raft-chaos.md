# Task 17: Linearizability Checker & 50-Seed Chaos Suite (`src/raft/linearizability.mjs`)

Read `ARCHITECTURE.md`, `src/raft/raft.mjs`, `src/raft/simulator.mjs`, and `package.json` first.

Implement:
1. `src/raft/linearizability.mjs`:
   - Wing & Gong / Porcupine-style linearizability checker for concurrent operation histories over arbitrary sequential specifications (built-in `kvRegisterSpec` supporting `get`, `put`, `delete`, `cas`, plus `counterSpec`).
   - Partitions history by independent keys when valid for massive speedup.
   - Uses backtracking DFS with bitset/memoized visited states (`(remainingOpsMask, stateHash)`) and configurable node expansion budget (`maxSteps`).
   - Returns `{ linearizable: true, linearizationOrder }` or `{ linearizable: false, counterexample, reason }`.
   - Also includes a helper to verify **strict serializability / stale-read detection** and generate SVG/ASCII timeline visualizations of histories.

2. `tests/raft-chaos.test.mjs`:
   - Unit tests for linearizability checker itself:
     - Known linearizable concurrent histories (overlapping read/write, CAS chains).
     - Known non-linearizable histories (stale read after completed write, split-brain write reordering, phantom CAS success).
   - **50-seed Raft Chaos Campaign** running `src/raft/simulator.mjs` across 3-node and 5-node clusters with randomized:
     - Symmetric & asymmetric partitions, partition heals
     - Node crashes & restarts (including leader kills mid-replication)
     - Packet drops, duplicates, high latency jitter, reordering
     - Periodic log compaction / snapshot installs
     - Concurrent client `put`, `get`, `cas`, `delete` operations
   - For every single seed: assert all 4 Raft safety invariants hold, final cluster converges after healing, and the recorded client history passes `checkLinearizability`!

Run `node --test tests/raft-chaos.test.mjs` and ensure exit code 0.
