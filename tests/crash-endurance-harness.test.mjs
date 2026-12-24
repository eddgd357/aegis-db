import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCrashEndurance } from '../benchmarks/crash-endurance.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const harnessPath = join(projectRoot, 'benchmarks', 'crash-endurance.mjs');

/**
 * @param {string[]} args
 * @param {number} [timeoutMs=15000]
 * @returns {Promise<{ code: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string }>}
 */
function runHarness(args, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [harnessPath, ...args], {
      cwd: projectRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`crash-endurance harness timed out after ${timeoutMs} ms\n${stdout}\n${stderr}`));
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

const naturalCompletionArgs = [
  '--cycles', '1',
  '--ops-per-cycle', '1',
  '--concurrency', '1',
  '--kill-min-ms', '5000',
  '--kill-max-ms', '5000',
];

test('CLI rejects a vacuous zero-hard-kill pass and explains how to fix it', { timeout: 20_000 }, async () => {
  const result = await runHarness([...naturalCompletionArgs, '--min-hard-kills', '1']);

  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.signal, null);
  assert.doesNotMatch(result.stdout, /PASSED/u);
  assert.match(result.stderr, /Crash endurance FAILED:/u);
  assert.match(result.stderr, /0 hard kill\(s\), below the required minimum of 1/u);
  assert.match(result.stderr, /workers exited before being hard-killed/u);
  assert.match(result.stderr, /--ops-per-cycle/u);
  assert.match(result.stderr, /--kill-min-ms\/--kill-max-ms/u);
});

test('a positive cycle count requires one hard kill by default', { timeout: 20_000 }, async () => {
  const result = await runHarness(naturalCompletionArgs);

  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /below the required minimum of 1/u);
  assert.doesNotMatch(result.stdout, /PASSED/u);
});

test('--min-hard-kills 0 explicitly permits natural worker completion', { timeout: 20_000 }, async () => {
  const result = await runHarness([...naturalCompletionArgs, '--min-hard-kills', '0']);

  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /PASSED: 1 cycle\(s\), 0 hard kill\(s\), [1-9]\d* acknowledged keys verified, 0 mismatches/u);
});

test('worker-loop runs execute genuine hard kills and recover every acknowledged write', { timeout: 20_000 }, async (t) => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-crash-harness-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const reportPath = join(directory, 'crash-endurance.json');
  const result = await runHarness([
    '--cycles', '2',
    '--worker-loop',
    '--ops-per-cycle', '5000',
    '--concurrency', '4',
    '--kill-min-ms', '150',
    '--kill-max-ms', '250',
    '--min-hard-kills', '2',
    '--report', reportPath,
  ]);

  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /PASSED: 2 cycle\(s\), 2 hard kill\(s\)/u);
  const summary = JSON.parse(await fs.readFile(reportPath, 'utf8'));
  assert.equal(summary.ok, true);
  assert.equal(summary.cyclesCompleted, 2);
  assert.ok(summary.hardKills >= 2, `expected at least two hard kills, received ${summary.hardKills}`);
  assert.ok(summary.finalVerifiedKeys > 0, 'expected acknowledged keys to be verified');
  assert.equal(summary.mismatches, 0);
  assert.equal(summary.cycles.length, 2);
  for (const cycle of summary.cycles) {
    assert.equal(cycle.killedHard, true);
    assert.equal(cycle.mismatches, 0);
    assert.ok(cycle.acknowledgedKeysVerified > 0);
    assert.ok(cycle.killDelayMs >= 150 && cycle.killDelayMs <= 250);
  }
});

test('programmatic API rejects negative and fractional minimum hard-kill counts', async () => {
  await assert.rejects(runCrashEndurance({ cycles: 0, minHardKills: -1 }), {
    name: 'RangeError',
    message: 'minHardKills must be a non-negative safe integer',
  });
  await assert.rejects(runCrashEndurance({ cycles: 0, minHardKills: 0.5 }), {
    name: 'RangeError',
    message: 'minHardKills must be a non-negative safe integer',
  });
});
