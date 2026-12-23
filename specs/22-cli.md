# Task 22: Interactive CLI REPL & Admin Diagnostics Tool (`src/cli/aegis-cli.mjs`)

Read `ARCHITECTURE.md`, `src/storage/lsm-store.mjs`, `src/storage/sstable.mjs`, `src/storage/wal.mjs`, `src/query/executor.mjs`, and `package.json` first.

Implement a polished, zero-dependency CLI & REPL diagnostics tool in `src/cli/aegis-cli.mjs`:

## Requirements
- **Modes**:
  - Interactive REPL (`node src/cli/aegis-cli.mjs --data ./dir`) using `node:readline` with command history, multi-line SQL support (until `;`), ASCII table formatting, and timing printout (`(1.23 ms)`).
  - One-shot command mode (`--exec "<cmd>"`, `--format json|table|csv`) for automation/scripts.
- **Dot-Commands & Admin Diagnostics**:
  - `.help`, `.tables`, `.stats`, `.flush`, `.compact [full]`, `.checkpoint <destDir>`
  - `.get <key>`, `.put <key> <value>`, `.del <key>`, `.scan [prefix] [limit]`
  - `.explain <sql>` (prints formatted logical + physical query plan tree)
  - `.promql <expr> [start] [end] [step]`
  - `.inspect-sst <path>` (opens SSTable, prints meta block, level, min/max keys, Bloom fill ratio, verifies all block CRCs)
  - `.inspect-wal <path>` (scans WAL frames, prints recovered count, torn-write diagnostics)
  - `.quit` / `.exit`
- Export programmatic `executeCliCommand(ctx, line)` helper so tests can drive every command cleanly without spawning fragile TTY sessions.
- `tests/cli.test.mjs`:
  - Test every dot-command, SQL execution, multi-line buffering, `.explain`, `.inspect-sst` on a real flushed SSTable, `.inspect-wal` on a real + corrupted WAL, JSON/CSV/table formatting, error handling, and one-shot `--exec` subprocess execution.

Run `node --test tests/cli.test.mjs` and ensure exit code 0.
