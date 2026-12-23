# Task 18: Multi-Raft Sharded KV, Consistent Hashing & 2PC/Percolator (`src/raft/multi-raft.mjs`)

Read `ARCHITECTURE.md`, `src/raft/raft.mjs`, `src/raft/simulator.mjs`, and `package.json` first.

Implement a distributed sharded KV simulation layer in `src/raft/multi-raft.mjs`:

## Requirements
- **ConsistentHashRing** (`src/raft/consistent-hash.mjs`):
  - Virtual nodes (configurable replicas per physical shard/node, default 64).
  - Deterministic Murmur3/FNV hash placement, minimal key movement on node add/remove, replica set lookup (`getPreferenceList(key, replicationFactor)`), skew/balance statistics.
- **MultiRaftCluster**:
  - Hosts multiple independent Raft replica groups (shards), each managing a key range/partition with its own deterministic replication over virtual nodes.
  - Shard routing, leader lookup & stale-leader redirect retry handling.
  - Dynamic **shard rebalancing / split** simulation (splitting a hot shard range into two ranges with state transfer).
- **Distributed Transactions (Percolator / Two-Phase Commit)**:
  - Cross-shard atomic transactions coordinated across multiple Raft groups:
    - Primary key lock + secondary locks + write records + commit timestamp (Percolator-style MVCC 2PC) with simulated timestamp oracle (`TSO`).
    - Prewrite phase across all involved shards -> Commit primary -> async/sync Commit secondary -> clean Rollback/Abort on conflict or partial prewrite failure.
    - Crash recovery helper: secondary encounters orphan lock -> checks primary commit record -> rolls forward if committed, rolls back if aborted.
- `tests/multi-raft.test.mjs`:
  - Consistent hashing balance test (coefficient of variation) & minimal remapping check when adding/removing nodes.
  - Multi-shard routing & leader failover inside each shard group independently.
  - Cross-shard atomic Percolator transfer tests: concurrent transfers conserving total sum across 4+ shards.
  - Simulated coordinator crash after primary commit (roll-forward resolves orphan secondary lock) and before primary commit (roll-back cleans locks).
  - Shard split preserving every single key/value with zero loss or duplication.

Run `node --test tests/multi-raft.test.mjs` and ensure exit code 0.
