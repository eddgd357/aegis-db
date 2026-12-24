#!/usr/bin/env node

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LSMStore } from '../src/storage/lsm-store.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);

function parseArgs(argv) {
  const opts = {
    worker: false,
    dataDir: null,
    oraclePath: null,
    runTag: '0',
    cycles: 5,
    durationSec: 0,
    maxOpsPerCycle: 500,
    killAfterMsMin: 120,
    killAfterMsMax: 450,
    reportPath: null,
    keepTemp: false,
    concurrency: 12,
    minHardKills: null,
    workerLoop: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--worker') opts.worker = true;
    else if (a === '--data-dir') opts.dataDir = argv[++i];
    else if (a === '--oracle') opts.oraclePath = argv[++i];
    else if (a === '--run-tag') opts.runTag = argv[++i];
    else if (a === '--cycles') opts.cycles = Math.max(1, Number.parseInt(argv[++i], 10) || 5);
    else if (a === '--duration-sec') opts.durationSec = Math.max(0, Number.parseInt(argv[++i], 10) || 0);
    else if (a === '--ops-per-cycle') opts.maxOpsPerCycle = Math.max(1, Number.parseInt(argv[++i], 10) || 500);
    else if (a === '--kill-min-ms') opts.killAfterMsMin = Math.max(1, Number.parseInt(argv[++i], 10) || 120);
    else if (a === '--kill-max-ms') opts.killAfterMsMax = Math.max(opts.killAfterMsMin, Number.parseInt(argv[++i], 10) || 450);
    else if (a === '--concurrency') opts.concurrency = Math.max(1, Number.parseInt(argv[++i], 10) || 12);
    else if (a === '--min-hard-kills') {
      const value = Number(argv[++i]);
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError('--min-hard-kills must be a non-negative safe integer');
      }
      opts.minHardKills = value;
    }
    else if (a === '--worker-loop') opts.workerLoop = true;
    else if (a === '--report') opts.reportPath = argv[++i];
    else if (a === '--keep-temp') opts.keepTemp = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node benchmarks/crash-endurance.mjs [--cycles N] [--duration-sec S] [--ops-per-cycle K] [--concurrency C] [--kill-min-ms MS] [--kill-max-ms MS] [--min-hard-kills N] [--worker-loop] [--report path]');
      process.exit(0);
    } else {
      throw new RangeError(`Unknown option: ${a}`);
    }
  }
  opts.minHardKills ??= opts.cycles > 0 ? Math.min(opts.cycles, 1) : 0;
  return opts;
}

function forceKillProcess(pid) {
  if (!pid) return false;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
      return true;
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 'SIGKILL');
    return true;
  } catch {
    return false;
  }
}

function removeStaleLock(dataDir) {
  const lockPath = path.join(dataDir, 'LOCK');
  try {
    if (fs.existsSync(lockPath)) fs.rmSync(lockPath, { force: true });
  } catch {
    // ignore
  }
}

function readBaseline(baselinePath) {
  const baseline = new Map();
  if (!fs.existsSync(baselinePath)) return baseline;
  const parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  for (const [key, entry] of Object.entries(parsed)) {
    baseline.set(key, entry);
  }
  return baseline;
}

function writeBaseline(baselinePath, baseline) {
  const obj = Object.create(null);
  for (const [key, entry] of baseline.entries()) {
    obj[key] = entry;
  }
  const tmpPath = `${baselinePath}.tmp`;
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeFileSync(fd, `${JSON.stringify(obj)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, baselinePath);
}

function readCycleWal(cycleWalPath) {
  const acks = new Map();
  const ackedOpIds = new Set();
  const pendingByKey = new Map();
  if (!fs.existsSync(cycleWalPath)) {
    return { acks, pendingByKey };
  }
  const rawPending = [];
  const lines = fs.readFileSync(cycleWalPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      break;
    }
    if (!rec || typeof rec.key !== 'string' || typeof rec.opId !== 'string') continue;
    if (rec.phase === 'pending') {
      rawPending.push(rec);
    } else if (rec.phase === 'ack' && typeof rec.seq === 'number') {
      ackedOpIds.add(rec.opId);
      const prev = acks.get(rec.key);
      if (!prev || rec.seq >= prev.seq) {
        acks.set(rec.key, { seq: rec.seq, type: rec.type, value: rec.type === 'delete' ? null : rec.value });
      }
    }
  }
  for (const rec of rawPending) {
    if (ackedOpIds.has(rec.opId)) continue;
    let list = pendingByKey.get(rec.key);
    if (!list) {
      list = [];
      pendingByKey.set(rec.key, list);
    }
    list.push({ opId: rec.opId, type: rec.type, value: rec.type === 'delete' ? null : rec.value });
  }
  return { acks, pendingByKey };
}

async function runWorker(opts) {
  const store = await LSMStore.open(opts.dataDir, {
    syncOnWrite: true,
    groupCommit: true,
    groupCommitMaxBatch: 64,
    writeBufferSize: 64 * 1024,
    backgroundFlush: false,
    backgroundCompaction: false,
  });
  const fd = fs.openSync(opts.oraclePath, 'a');
  const writeOracle = (entry) => {
    const line = `${JSON.stringify(entry)}\n`;
    fs.writeSync(fd, line, null, 'utf8');
    fs.fsyncSync(fd);
  };
  let nextIdx = 0;
  let ackCount = 0;
  const workerId = process.pid;
  const active = async () => {
    while (opts.workerLoop || nextIdx < opts.maxOpsPerCycle) {
      const idx = nextIdx++;
      const opId = `${opts.runTag}:${idx}`;
      const key = `acct:${String(idx % 80).padStart(4, '0')}`;
      const isDelete = idx % 17 === 16;
      const type = isDelete ? 'delete' : 'put';
      const value = isDelete ? null : `run=${opts.runTag}|pid=${workerId}|idx=${idx}|payload=${'X'.repeat(64 + (idx % 128))}`;
      // Record intent BEFORE submitting so an un-acked write that durably lands in WAL
      // before hard-kill is distinguishable from data corruption or lost acks.
      writeOracle({ phase: 'pending', opId, key, type, value });
      const seq = isDelete ? await store.delete(key) : await store.put(key, value);
      // Record ACK ONLY after LSMStore confirms durable WAL fsync completion.
      writeOracle({ phase: 'ack', opId, key, seq, type, value });
      ackCount += 1;
      if (ackCount % 40 === 0) {
        process.stdout.write(`ACK:${ackCount}\n`);
      }
      if (idx > 0 && idx % 180 === 0) {
        await store.flush();
      }
    }
  };
  const workers = Array.from({ length: opts.concurrency }, () => active());
  await Promise.all(workers);
  fs.closeSync(fd);
  // Deliberately notify completion; parent may hard-kill us well before this point.
  process.stdout.write(`DONE:${ackCount}\n`);
  await store.close();
}

/**
 * Runs repeated real OS-level hard-kill crash/recovery cycles verifying zero loss
 * of acknowledged durable writes.
 *
 * @param {object} [options]
 * @param {number} [options.cycles=5] Minimum number of cycles to execute.
 * @param {number} [options.durationSec=0] Optional additional run duration in seconds.
 * @param {number} [options.maxOpsPerCycle=500] Operation limit for each worker process; unlimited in loop mode.
 * @param {number} [options.killAfterMsMin=120] Minimum delay before the hard kill.
 * @param {number} [options.killAfterMsMax=450] Maximum delay before the hard kill.
 * @param {number} [options.concurrency=12] Concurrent operations within each worker.
 * @param {number} [options.minHardKills] Required kills; defaults to one for positive cycle counts and zero otherwise.
 * @param {boolean} [options.workerLoop=false] Keep workers active until the parent hard-kills them.
 * @param {string} [options.dataDir] Existing scratch directory; an owned temporary directory is used by default.
 * @param {string|null} [options.reportPath=null] Optional JSON summary destination.
 * @param {boolean} [options.keepTemp=false] Preserve an owned temporary directory after the run.
 * @returns {Promise<object>} Cycle details and aggregate crash-recovery verification results.
 */
export async function runCrashEndurance(options = {}) {
  const cycles = options.cycles ?? 5;
  const opts = {
    cycles,
    durationSec: options.durationSec ?? 0,
    maxOpsPerCycle: options.maxOpsPerCycle ?? 500,
    killAfterMsMin: options.killAfterMsMin ?? 120,
    killAfterMsMax: options.killAfterMsMax ?? 450,
    concurrency: options.concurrency ?? 12,
    reportPath: options.reportPath ?? null,
    keepTemp: options.keepTemp ?? false,
    minHardKills: options.minHardKills ?? (cycles > 0 ? Math.min(cycles, 1) : 0),
    workerLoop: options.workerLoop ?? false,
  };
  if (!Number.isSafeInteger(opts.minHardKills) || opts.minHardKills < 0) {
    throw new RangeError('minHardKills must be a non-negative safe integer');
  }
  const dataDir = options.dataDir ?? fs.mkdtempSync(path.join(tmpdir(), 'aegis-crash-endurance-'));
  const ownedDir = !options.dataDir;
  const baselinePath = path.join(dataDir, 'baseline.json');
  const cycleWalPath = path.join(dataDir, 'cycle-wal.jsonl');
  const dbDir = path.join(dataDir, 'db');
  fs.mkdirSync(dbDir, { recursive: true });
  const baseline = readBaseline(baselinePath);

  const startedAt = Date.now();
  const deadline = opts.durationSec > 0 ? startedAt + opts.durationSec * 1000 : Number.POSITIVE_INFINITY;
  const cycleResults = [];
  let cycle = 0;

  try {
    while (cycle < opts.cycles || (opts.durationSec > 0 && Date.now() < deadline)) {
      if (opts.durationSec > 0 && Date.now() >= deadline) break;
      cycle += 1;
      const cycleStart = Date.now();
      const killDelay = opts.killAfterMsMin
        + Math.floor(Math.random() * Math.max(1, opts.killAfterMsMax - opts.killAfterMsMin));
      fs.rmSync(cycleWalPath, { force: true });

      const workerArgs = [
        SCRIPT_PATH,
        '--worker',
        '--data-dir', dbDir,
        '--oracle', cycleWalPath,
        '--run-tag', `c${cycle}`,
        '--ops-per-cycle', String(opts.maxOpsPerCycle),
        '--concurrency', String(opts.concurrency),
      ];
      if (opts.workerLoop) workerArgs.push('--worker-loop');
      const child = spawn(process.execPath, workerArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

      let stdout = '';
      let stderr = '';
      let killed = false;
      let killTimer = null;
      let fallbackTimer = null;
      const armKillTimer = () => {
        if (killTimer !== null) return;
        if (fallbackTimer !== null) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        killTimer = setTimeout(() => {
          if (stdout.includes('DONE:')) return;
          killed = forceKillProcess(child.pid);
        }, killDelay);
      };
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        if (opts.workerLoop && stdout.includes('ACK:')) {
          armKillTimer();
        }
      });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

      if (opts.workerLoop) {
        // Wait for the first ACK batch on slower CI runners, with a safety cap.
        fallbackTimer = setTimeout(armKillTimer, 10_000);
      } else {
        armKillTimer();
      }

      const exitCode = await new Promise((resolve) => {
        child.once('close', (code) => {
          if (killTimer !== null) clearTimeout(killTimer);
          if (fallbackTimer !== null) clearTimeout(fallbackTimer);
          resolve(code);
        });
      });

      // Simulate abrupt crash recovery: remove stale advisory lock left by killed PID.
      removeStaleLock(dbDir);

      const { acks: cycleAcks, pendingByKey } = readCycleWal(cycleWalPath);
      const keysToCheck = new Set([...baseline.keys(), ...cycleAcks.keys(), ...pendingByKey.keys()]);
      const nextBaseline = new Map(baseline);
      const verifier = await LSMStore.open(dbDir, {
        syncOnWrite: true,
        groupCommit: true,
        backgroundFlush: false,
        backgroundCompaction: false,
      });
      let mismatches = 0;
      let firstMismatch = null;
      let verifiedAckKeys = 0;
      let inFlightCommitted = 0;
      try {
        for (const key of keysToCheck) {
          const prevAck = baseline.get(key) ?? null;
          const cycleAck = cycleAcks.get(key) ?? null;
          const expected = cycleAck && (!prevAck || cycleAck.seq >= prevAck.seq) ? cycleAck : prevAck;
          const pending = pendingByKey.get(key) ?? [];
          const entry = await verifier.getEntry(key);
          const actualType = entry === null ? null : entry.type;
          const actualValue = entry === null || entry.type === 'delete' ? null : entry.value.toString('utf8');
          const matchesPending = () => pending.some((p) => p.type === actualType && p.value === actualValue);

          if (expected !== null) {
            verifiedAckKeys += 1;
            if (entry === null) {
              mismatches += 1;
              if (!firstMismatch) firstMismatch = { key, reason: 'missing_key', expected, actual: null };
            } else if (entry.seq < expected.seq) {
              mismatches += 1;
              if (!firstMismatch) firstMismatch = { key, reason: 'seq_rollback', expected, actual: { seq: entry.seq, type: actualType, value: actualValue } };
            } else if (entry.seq === expected.seq) {
              if (actualType !== expected.type || actualValue !== expected.value) {
                mismatches += 1;
                if (!firstMismatch) firstMismatch = { key, reason: 'value_mismatch', expected, actual: { seq: entry.seq, type: actualType, value: actualValue } };
              }
            } else if (matchesPending()) {
              inFlightCommitted += 1;
            } else {
              mismatches += 1;
              if (!firstMismatch) firstMismatch = { key, reason: 'unexpected_newer_value', expected, actual: { seq: entry.seq, type: actualType, value: actualValue } };
            }
            if (entry !== null) {
              nextBaseline.set(key, { seq: entry.seq, type: actualType, value: actualValue });
            }
          } else if (entry !== null) {
            if (!matchesPending()) {
              mismatches += 1;
              if (!firstMismatch) firstMismatch = { key, reason: 'phantom_key', expected: null, actual: { seq: entry.seq, type: actualType, value: actualValue } };
            } else {
              inFlightCommitted += 1;
              nextBaseline.set(key, { seq: entry.seq, type: actualType, value: actualValue });
            }
          }
        }
        if (mismatches > 0) {
          throw new Error(`Crash endurance cycle ${cycle} lost or corrupted ${mismatches} key(s): ${JSON.stringify(firstMismatch)}`);
        }
        const stats = verifier.stats();
        cycleResults.push({
          cycle,
          killedHard: killed,
          exitCode,
          killDelayMs: killDelay,
          durationMs: Date.now() - cycleStart,
          acknowledgedKeysVerified: verifiedAckKeys,
          inFlightCommitted,
          recoveredWalRecords: stats.wal.recoveredRecords,
          mismatches,
        });
      } finally {
        await verifier.close();
      }
      baseline.clear();
      for (const [k, v] of nextBaseline.entries()) baseline.set(k, v);
      writeBaseline(baselinePath, baseline);
      fs.rmSync(cycleWalPath, { force: true });
      if (!killed && exitCode !== 0) {
        throw new Error(`Worker exited unexpectedly before kill timer (code=${exitCode}): ${stderr.slice(-500)}`);
      }
    }

    const summary = {
      ok: true,
      cyclesCompleted: cycleResults.length,
      hardKills: cycleResults.filter((r) => r.killedHard).length,
      totalElapsedMs: Date.now() - startedAt,
      finalVerifiedKeys: cycleResults.at(-1)?.acknowledgedKeysVerified ?? 0,
      mismatches: 0,
      cycles: cycleResults,
    };
    if (opts.cycles > 0 && summary.finalVerifiedKeys <= 0) {
      throw new Error('Crash endurance completed without verifying any acknowledged writes');
    }
    if (summary.hardKills < opts.minHardKills) {
      throw new Error(
        `Crash endurance recorded ${summary.hardKills} hard kill(s), below the required minimum of ${opts.minHardKills}; `
        + 'workers exited before being hard-killed. Use a larger --ops-per-cycle or --worker-loop, '
        + 'or shorten --kill-min-ms/--kill-max-ms.',
      );
    }
    if (opts.reportPath) {
      fs.mkdirSync(path.dirname(path.resolve(opts.reportPath)), { recursive: true });
      fs.writeFileSync(opts.reportPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    }
    return summary;
  } finally {
    if (ownedDir && !opts.keepTemp) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.worker) {
    runWorker(opts).catch((err) => {
      console.error(err?.stack || err);
      process.exit(1);
    });
  } else {
    runCrashEndurance(opts).then((summary) => {
      console.log(`Crash endurance PASSED: ${summary.cyclesCompleted} cycle(s), ${summary.hardKills} hard kill(s), ${summary.finalVerifiedKeys} acknowledged keys verified, 0 mismatches (${summary.totalElapsedMs} ms).`);
    }).catch((err) => {
      console.error(`Crash endurance FAILED: ${err?.message || err}`);
      process.exit(1);
    });
  }
}
