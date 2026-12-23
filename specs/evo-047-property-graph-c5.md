# Evolution Task: Property Graph Engine (Cycle 5)

Read `ARCHITECTURE.md` and `src/storage/lsm-store.mjs`.

Implement a property graph database engine in `src/graph/`:
- `src/graph/graph-store.mjs`: vertices & directed/undirected labeled edges with arbitrary JSON properties, adjacency lists (in/out), secondary label indexes, atomic batch mutations, and JSON/binary persistence.
- `src/graph/algorithms.mjs`: BFS/DFS traversals, Dijkstra shortest path, bidirectional BFS, connected components, Tarjan strongly connected components, topological sort with cycle detection, PageRank, and k-hop neighborhood queries.
- `src/graph/pattern-query.mjs`: concise Cypher-like pattern matcher (`MATCH (a:User)-[r:FOLLOWS]->(b:User) WHERE ... RETURN ...`).
- `tests/graph.test.mjs`: correctness tests on classic directed/weighted/cyclic graphs, PageRank convergence checks, pattern-matcher tests, and random graph differential checks.

Run `node --test tests/graph.test.mjs` until exit code 0.