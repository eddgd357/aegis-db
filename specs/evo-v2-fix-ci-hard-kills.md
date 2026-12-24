# High-Priority Verification Fix: Prevent Vacuous 0-Hard-Kill Crash Endurance Passes

An external review discovered that running:
`node benchmarks/crash-endurance.mjs --cycles 5 --ops-per-cycle 300 --concurrency 8`
on fast Linux machines can print `PASSED: 5 cycle(s), 0 hard kill(s)` with exit code 0!
Why: workers finished 300 ops and printed `DONE:` before the 120-450 ms kill timer fired, so the parent skipped killing them, yet `runCrashEndurance` did not assert `hardKills >= minHardKills`.

Fix cleanly:
1. In `benchmarks/crash-endurance.mjs`:
   - Add `--min-hard-kills <n>` (default: `Math.min(opts.cycles, 1)` when `opts.cycles > 0` unless explicitly passed `--min-hard-kills 0`).
   - Add an automatic safety assertion: if `summary.hardKills < opts.minHardKills`, throw an error and exit non-zero explaining that workers exited before being hard-killed (suggest larger `--ops-per-cycle` or shorter `--kill-min-ms`/`--kill-max-ms`).
   - Also keep checking `summary.finalVerifiedKeys > 0` when `opts.cycles > 0`.
   - Ensure workers in fast CI environments actually do enough work (or allow `--worker-loop` / larger `--ops-per-cycle` and shorter kill window) while keeping Windows and Linux runs fast (< 15s for 5 cycles).
2. Note: you are explicitly permitted to update the single crash-endurance command line inside `.github/workflows/test.yml` ONLY (e.g. `--cycles 5 --ops-per-cycle 5000 --concurrency 12 --kill-min-ms 30 --kill-max-ms 120 --min-hard-kills 5`) so Linux and Windows CI genuinely execute 5 real hard kills! Do NOT alter any other workflow step or permissions.
3. Write `tests/crash-endurance-harness.test.mjs` verifying:
   - Running with `--ops-per-cycle 1 --kill-min-ms 500 --min-hard-kills 1` fails cleanly (proving vacuous 0-kill passes are now rejected!).
   - Running with real hard-kill parameters genuinely achieves `hardKills >= 2`, `finalVerifiedKeys > 0`, and `mismatches === 0`.
4. Run `node --test tests/crash-endurance-harness.test.mjs` and `npm test` until exit code 0.