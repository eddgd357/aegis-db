import { performance } from 'node:perf_hooks';

import { RaftSimulator } from '../src/raft/simulator.mjs';
import { assertPositiveMetrics, latencyMetrics, positive } from './lib.mjs';

export const RAFT_SCALES = Object.freeze({
  quick: Object.freeze({ operationCount: 20 }),
  full: Object.freeze({ operationCount: 200 }),
});

export const RAFT_NETWORKS = Object.freeze({
  clean: Object.freeze({
    minLatencyMs: 1,
    maxLatencyMs: 3,
    dropRate: 0,
    duplicateRate: 0,
    reorderProbability: 0,
  }),
  faulty: Object.freeze({
    minLatencyMs: 1,
    maxLatencyMs: 7,
    dropRate: 0.025,
    duplicateRate: 0.08,
    reorderProbability: 0.25,
  }),
});

/**
 * @param {'clean'|'faulty'} networkName
 * @param {{mode?: 'quick'|'full', seed?: number, operationCount?: number, saturated?: boolean, inFlight?: number}} [options={}]
 */
export function runRaftScenario(networkName, options = {}) {
  const network = RAFT_NETWORKS[networkName];
  if (network === undefined) throw new RangeError(`Unknown Raft network: ${networkName}`);
  const mode = options.mode ?? 'quick';
  if (!Object.hasOwn(RAFT_SCALES, mode)) throw new RangeError(`Unknown benchmark mode: ${mode}`);
  const operationCount = options.operationCount ?? RAFT_SCALES[mode].operationCount;
  if (!Number.isSafeInteger(operationCount) || operationCount < 1) {
    throw new RangeError('operationCount must be a positive safe integer');
  }
  const saturated = options.saturated ?? false;
  if (typeof saturated !== 'boolean') throw new TypeError('saturated must be a boolean');
  const inFlight = options.inFlight ?? 16;
  if (!Number.isSafeInteger(inFlight) || inFlight < 1) {
    throw new RangeError('inFlight must be a positive safe integer');
  }
  const simulator = new RaftSimulator({
    seed: options.seed ?? 0x5eed,
    clusterSize: 3,
    electionTimeoutMs: [40, 80],
    heartbeatIntervalMs: 10,
    ...network,
  });
  simulator.waitForLeader({ timeoutMs: 2_000 });
  const virtualStarted = simulator.time;
  const eventsStarted = simulator.steps;
  const wallStarted = performance.now();
  const submitOperation = (index, atTime) => simulator.submit({
    clientId: `benchmark-client-${index % 4}`,
    type: 'put',
    key: `benchmark-key-${index}`,
    arg: { index, payload: `value-${index}` },
    atTime,
  });
  let nextOperation = 0;
  let maximumInFlight = 0;
  const openRecords = new Set();
  const submitTracked = (index, atTime) => {
    submitOperation(index, atTime);
    openRecords.add(simulator.history.at(-1));
  };
  const drainCompleted = () => {
    for (const record of openRecords) {
      if (record.completeTime !== null) openRecords.delete(record);
    }
  };
  const fillWindow = () => {
    drainCompleted();
    while (nextOperation < operationCount && openRecords.size < inFlight) {
      submitTracked(nextOperation, simulator.time);
      nextOperation += 1;
      maximumInFlight = Math.max(maximumInFlight, openRecords.size);
    }
  };
  if (saturated) {
    fillWindow();
  } else {
    for (let index = 0; index < operationCount; index += 1) {
      submitTracked(index, virtualStarted + index * 10);
    }
    nextOperation = operationCount;
    maximumInFlight = operationCount;
  }
  const deadline = virtualStarted + operationCount * 100 + 5_000;
  let processedEvents = 0;
  const maximumEvents = Math.max(100_000, operationCount * 2_000);
  while (nextOperation < operationCount || openRecords.size > 0) {
    if (simulator.time >= deadline || simulator.queue.nextTime === null) {
      throw new RangeError(`${networkName} Raft simulation did not finish by virtual time ${deadline}`);
    }
    if (processedEvents >= maximumEvents) {
      throw new RangeError(`${networkName} Raft simulation exceeded ${maximumEvents} events`);
    }
    simulator.step();
    processedEvents += 1;
    if (saturated) fillWindow();
    else drainCompleted();
  }
  const wallDurationMs = positive(performance.now() - wallStarted);
  const virtualDurationMs = positive(simulator.time - virtualStarted);
  const completed = simulator.history.filter((entry) => entry.completeTime !== null && entry.ok);
  const rejected = simulator.history.filter((entry) => entry.completeTime !== null && !entry.ok).length;
  const incomplete = simulator.history.length - completed.length - rejected;
  if (completed.length === 0) throw new Error(`${networkName} Raft simulation committed no operations`);
  const commitLatencies = completed.map((entry) => positive(entry.completeTime - entry.invokeTime));
  simulator.verifySafety();

  const metrics = {
    virtualConsensusCommitsPerSecond: positive(completed.length * 1000 / virtualDurationMs),
    wallClockSimulationSpeed: positive(virtualDurationMs / wallDurationMs),
    wallClockCommitsPerSecond: positive(completed.length * 1000 / wallDurationMs),
    simulationEventsPerSecond: positive((simulator.steps - eventsStarted) * 1000 / wallDurationMs),
    successfulCommitRatio: positive(completed.length / operationCount),
    virtualDurationMs,
    wallDurationMs,
    commitLatency: latencyMetrics(commitLatencies),
  };
  assertPositiveMetrics(metrics);
  return {
    scenario: networkName,
    mode,
    scheduling: saturated ? 'saturated' : 'paced',
    inFlight: saturated ? inFlight : null,
    maximumInFlight,
    seed: options.seed ?? 0x5eed,
    operationCount,
    committed: completed.length,
    rejected,
    incomplete,
    events: simulator.steps,
    finalVirtualTimeMs: simulator.time,
    metrics,
    network: simulator.network.getState(),
  };
}

/** @param {{mode?: 'quick'|'full', seed?: number, operationCount?: number, saturated?: boolean, inFlight?: number}} [options={}] */
export function runRaftBenchmark(options = {}) {
  const scenarios = ['clean', 'faulty'].map((scenario, index) => runRaftScenario(scenario, {
    ...options,
    seed: (options.seed ?? 0x5eed) + index * 101,
  }));
  return { mode: options.mode ?? 'quick', scenarios };
}

export const runBenchmark = runRaftBenchmark;
