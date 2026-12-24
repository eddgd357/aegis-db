// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { isDeepStrictEqual } from 'node:util';

import { stableStringify } from './simulator.mjs';

/**
 * @typedef {string | number} OperationId
 * @typedef {{
 *   opId?: OperationId, id?: OperationId, clientId?: string, type?: string, op?: string,
 *   key?: unknown, arg?: unknown, value?: unknown, result?: unknown, output?: unknown,
 *   invokeTime?: number, completeTime?: number | null, start?: number, end?: number | null,
 *   startTime?: number, endTime?: number | null, invocation?: number, completion?: number | null,
 *   ok?: boolean
 * }} HistoryOperation
 * @typedef {HistoryOperation & {
 *   opId: OperationId, type: string, arg: unknown, result: unknown,
 *   invokeTime: number, completeTime: number
 * }} CompletedOperation
 * @typedef {{
 *   state: unknown, result?: unknown, output?: unknown, valid?: boolean
 * }} Transition
 * @typedef {{
 *   name?: string,
 *   initialState?: unknown | ((key?: unknown) => unknown),
 *   apply?: (state: unknown, operation: CompletedOperation) => Transition | null | false,
 *   step?: (state: unknown, operation: CompletedOperation) => Transition | null | false,
 *   cloneState?: (state: unknown) => unknown,
 *   stateHash?: (state: unknown) => string,
 *   equals?: (actual: unknown, expected: unknown) => boolean,
 *   partitionByKey?: boolean,
 *   independentKeys?: boolean
 * }} SequentialSpec
 * @typedef {{
 *   spec?: SequentialSpec | 'kv' | 'counter', maxSteps?: number,
 *   partitionByKey?: boolean, includeIncomplete?: boolean, includeRejected?: boolean
 * }} CheckerOptions
 * @typedef {{ linearizable: true, linearizationOrder: OperationId[] } |
 *   { linearizable: false, counterexample: CompletedOperation[], reason: string }} CheckResult
 */

const DEFAULT_MAX_STEPS = 1_000_000;

/** @param {unknown} value @param {string} name @param {number} [minimum] */
function assertInteger(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${name} must be a safe integer >= ${minimum}`);
  }
}

/** @param {unknown} value @param {string} name @returns {asserts value is number} */
function assertTime(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
}

/** @param {HistoryOperation} operation @param {number} index */
function invocationOf(operation, index) {
  return operation.invokeTime ?? operation.startTime ?? operation.start ?? operation.invocation ?? index * 2;
}

/** @param {HistoryOperation} operation @param {number} index */
function completionOf(operation, index) {
  if (Object.hasOwn(operation, 'completeTime')) return operation.completeTime;
  if (Object.hasOwn(operation, 'endTime')) return operation.endTime;
  if (Object.hasOwn(operation, 'end')) return operation.end;
  if (Object.hasOwn(operation, 'completion')) return operation.completion;
  return index * 2 + 1;
}

/** @param {HistoryOperation[]} history @param {boolean} includeIncomplete @param {boolean} includeRejected */
function normalizeHistory(history, includeIncomplete, includeRejected) {
  if (!Array.isArray(history)) throw new TypeError('History must be an array');
  const operations = [];
  const identifiers = new Set();
  for (let index = 0; index < history.length; index += 1) {
    const source = history[index];
    if (source === null || typeof source !== 'object') {
      throw new TypeError(`History operation ${index} must be an object`);
    }
    const invokeTime = invocationOf(source, index);
    const completeTime = completionOf(source, index);
    assertTime(invokeTime, `Operation ${index} invocation time`);
    if (completeTime === null || completeTime === undefined) {
      if (includeIncomplete) {
        operations.push({ ...structuredClone(source), opId: source.opId ?? source.id ?? index + 1, invokeTime, completeTime: null });
      }
      continue;
    }
    assertTime(completeTime, `Operation ${index} completion time`);
    if (completeTime < invokeTime) {
      throw new RangeError(`Operation ${index} completes before it is invoked`);
    }
    if (!includeRejected && source.ok === false) continue;
    const opId = source.opId ?? source.id ?? index + 1;
    if ((typeof opId !== 'string' && typeof opId !== 'number') || opId === '') {
      throw new TypeError(`Operation ${index} has an invalid opId`);
    }
    const identifier = stableStringify(opId);
    if (identifiers.has(identifier)) throw new RangeError(`Duplicate operation id: ${String(opId)}`);
    identifiers.add(identifier);
    const type = source.type ?? source.op;
    if (typeof type !== 'string' || type.length === 0) {
      throw new TypeError(`Operation ${String(opId)} requires a non-empty type`);
    }
    const arg = source.arg !== undefined ? source.arg : source.value;
    const result = Object.hasOwn(source, 'result') ? source.result : source.output;
    operations.push({
      ...structuredClone(source),
      opId,
      type,
      arg: structuredClone(arg),
      result: structuredClone(result),
      invokeTime,
      completeTime,
      ok: source.ok ?? true,
    });
  }
  operations.sort((a, b) => a.invokeTime - b.invokeTime
    || (a.completeTime ?? Infinity) - (b.completeTime ?? Infinity)
    || stableStringify(a.opId).localeCompare(stableStringify(b.opId)));
  return operations;
}

/** @param {CompletedOperation[]} operations */
function precedenceMasks(operations) {
  const bits = operations.map((_, index) => 1n << BigInt(index));
  const completed = operations.map((operation, index) => ({
    completeTime: operation.completeTime,
    bit: bits[index],
  })).sort((left, right) => left.completeTime - right.completeTime);
  const prefixes = [0n];
  for (const operation of completed) prefixes.push(prefixes.at(-1) | operation.bit);
  return operations.map((operation, index) => {
    let low = 0;
    let high = completed.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (completed[middle].completeTime <= operation.invokeTime) low = middle + 1;
      else high = middle;
    }
    return prefixes[low] & ~bits[index];
  });
}

/** @param {CompletedOperation} operation @returns {unknown} */
function casExpected(operation) {
  if (Array.isArray(operation.arg)) return operation.arg[0];
  if (operation.arg !== null && typeof operation.arg === 'object') return operation.arg.expected ?? null;
  return operation.arg ?? null;
}

/** @param {CompletedOperation} operation @returns {unknown} */
function casValue(operation) {
  if (Array.isArray(operation.arg)) return operation.arg[1];
  if (operation.arg !== null && typeof operation.arg === 'object') return operation.arg.value;
  return undefined;
}

/** A sequential multi-key register specification; missing and deleted keys read as null. */
export const kvRegisterSpec = Object.freeze({
  name: 'kv-register',
  partitionByKey: true,
  initialState: () => new Map(),
  /** @param {Map<unknown, unknown>} state @param {CompletedOperation} operation */
  apply(state, operation) {
    const current = state.has(operation.key) ? state.get(operation.key) : null;
    switch (operation.type) {
      case 'get':
        return { state, result: structuredClone(current) };
      case 'put':
        state.set(operation.key, structuredClone(operation.arg));
        return { state, result: structuredClone(operation.arg) };
      case 'delete': {
        const deleted = state.delete(operation.key);
        return { state, result: deleted };
      }
      case 'cas': {
        const changed = isDeepStrictEqual(current, casExpected(operation));
        if (changed) state.set(operation.key, structuredClone(casValue(operation)));
        return { state, result: changed };
      }
      default:
        return { state, valid: false };
    }
  },
});

/** A sequential counter supporting read/get, increment/inc, and add operations. */
export const counterSpec = Object.freeze({
  name: 'counter',
  initialState: () => 0,
  /** @param {number} state @param {CompletedOperation} operation */
  apply(state, operation) {
    switch (operation.type) {
      case 'read':
      case 'get':
        return { state, result: state };
      case 'increment':
      case 'inc': {
        const amount = operation.arg ?? 1;
        if (typeof amount !== 'number' || !Number.isFinite(amount)) return { state, valid: false };
        return { state: state + amount, result: state + amount };
      }
      case 'add': {
        if (typeof operation.arg !== 'number' || !Number.isFinite(operation.arg)) return { state, valid: false };
        return { state: state + operation.arg, result: state + operation.arg };
      }
      default:
        return { state, valid: false };
    }
  },
});

/** @param {SequentialSpec} spec @param {unknown} key */
function makeInitialState(spec, key) {
  const initial = typeof spec.initialState === 'function' ? spec.initialState(key) : spec.initialState;
  return spec.cloneState ? spec.cloneState(initial) : structuredClone(initial);
}

/** @param {SequentialSpec} spec @param {unknown} state @param {CompletedOperation} operation */
function applyOperation(spec, state, operation) {
  const apply = spec.apply ?? spec.step;
  if (typeof apply !== 'function') throw new TypeError('A sequential specification requires apply(state, operation)');
  const clone = spec.cloneState ?? structuredClone;
  const transition = apply(clone(state), operation);
  if (transition === null || transition === false || transition === undefined) return null;
  if (typeof transition !== 'object' || !Object.hasOwn(transition, 'state')) {
    throw new TypeError('Sequential transitions must return { state, result } or { state, output }');
  }
  if (transition.valid === false) return { valid: false, state: null };
  const result = Object.hasOwn(transition, 'result') ? transition.result : transition.output;
  const equals = spec.equals ?? isDeepStrictEqual;
  return { valid: equals(result, operation.result), state: transition.state };
}

/**
 * Search one independent history partition. A visited entry represents a failed
 * remaining-operation mask and sequential-state pair, so every alternative path
 * to that pair can be skipped without losing completeness.
 * @param {CompletedOperation[]} operations
 * @param {SequentialSpec} spec
 * @param {{ steps: number, maxSteps: number, exhausted: boolean }} budget
 * @param {unknown} partitionKey
 */
function searchPartition(operations, spec, budget, partitionKey) {
  const predecessors = precedenceMasks(operations);
  const visited = new Set();
  const hash = spec.stateHash ?? stableStringify;
  const fullMask = (1n << BigInt(operations.length)) - 1n;

  /** @param {bigint} remaining @param {unknown} state @returns {number[] | null} */
  function search(remaining, state) {
    if (remaining === 0n) return [];
    if (budget.steps >= budget.maxSteps) {
      budget.exhausted = true;
      return null;
    }
    budget.steps += 1;
    const visitedKey = `${remaining.toString(16)}:${hash(state)}`;
    if (visited.has(visitedKey)) return null;
    visited.add(visitedKey);

    for (let index = 0; index < operations.length; index += 1) {
      const bit = 1n << BigInt(index);
      if ((remaining & bit) === 0n || (remaining & predecessors[index]) !== 0n) continue;
      const transition = applyOperation(spec, state, operations[index]);
      if (transition === null || !transition.valid) continue;
      const suffix = search(remaining & ~bit, transition.state);
      if (suffix !== null) return [index, ...suffix];
      if (budget.exhausted) return null;
    }
    return null;
  }

  return search(fullMask, makeInitialState(spec, partitionKey));
}

/** @param {CompletedOperation[][]} partitions @param {number[][]} orders @param {CompletedOperation[]} allOperations */
function mergePartitionOrders(partitions, orders, allOperations) {
  const globalIndex = new Map(allOperations.map((operation, index) => [stableStringify(operation.opId), index]));
  const predecessors = precedenceMasks(allOperations);
  const localIndexes = partitions.map((partition, group) => orders[group].map((index) => (
    globalIndex.get(stableStringify(partition[index].opId))
  )));
  const cursors = partitions.map(() => 0);
  let completed = 0n;
  const merged = [];
  while (merged.length < allOperations.length) {
    let selected = -1;
    for (let group = 0; group < localIndexes.length && selected < 0; group += 1) {
      const candidate = localIndexes[group][cursors[group]];
      if (candidate === undefined) continue;
      const bit = 1n << BigInt(candidate);
      if ((completed & predecessors[candidate]) === predecessors[candidate] && (completed & bit) === 0n) {
        selected = candidate;
        cursors[group] += 1;
      }
    }
    if (selected < 0) throw new Error('Unable to merge independent linearization orders');
    completed |= 1n << BigInt(selected);
    merged.push(allOperations[selected].opId);
  }
  return merged;
}

/** @param {SequentialSpec | CheckerOptions | 'kv' | 'counter'} options @param {CheckerOptions} extraOptions */
function normalizeOptions(options, extraOptions) {
  if (typeof options === 'string') return { ...extraOptions, spec: options };
  if (options !== null && typeof options === 'object'
    && (typeof options.apply === 'function' || typeof options.step === 'function' || Object.hasOwn(options, 'initialState'))) {
    return { ...extraOptions, spec: /** @type {SequentialSpec} */ (options) };
  }
  return { ...options };
}

/**
 * Check a concurrent history with Wing-Gong/Porcupine-style backtracking.
 * Incomplete and rejected operations are ignored by default. When the sequential
 * specification declares independent keys, each key is searched separately and
 * the witnesses are merged according to global real-time precedence.
 * @param {HistoryOperation[]} history
 * @param {CheckerOptions | SequentialSpec | 'kv' | 'counter'} [options]
 * @param {CheckerOptions} [extraOptions]
 * @returns {CheckResult}
 */
export function checkLinearizability(history, options = {}, extraOptions = {}) {
  const normalizedOptions = normalizeOptions(options, extraOptions);
  const selectedSpec = normalizedOptions.spec ?? kvRegisterSpec;
  const spec = selectedSpec === 'counter' ? counterSpec
    : selectedSpec === 'kv' ? kvRegisterSpec : selectedSpec;
  if (spec === null || typeof spec !== 'object') throw new TypeError('Invalid sequential specification');
  const maxSteps = normalizedOptions.maxSteps ?? DEFAULT_MAX_STEPS;
  assertInteger(maxSteps, 'maxSteps');
  const operations = normalizeHistory(
    history,
    normalizedOptions.includeIncomplete ?? false,
    normalizedOptions.includeRejected ?? false,
  );
  const completed = /** @type {CompletedOperation[]} */ (operations.filter((operation) => operation.completeTime !== null));
  if (completed.length === 0) return { linearizable: true, linearizationOrder: [] };

  const canPartition = normalizedOptions.partitionByKey
    ?? (spec.partitionByKey === true || spec.independentKeys === true);
  const groups = new Map();
  if (canPartition && completed.every((operation) => Object.hasOwn(operation, 'key') && operation.key !== undefined)) {
    for (let index = 0; index < completed.length; index += 1) {
      const operation = completed[index];
      const key = stableStringify(operation.key);
      if (!groups.has(key)) groups.set(key, { key: operation.key, operations: [], indexes: [] });
      const group = groups.get(key);
      group.operations.push(operation);
      group.indexes.push(index);
    }
  } else {
    groups.set('all', { key: undefined, operations: completed, indexes: completed.map((_, index) => index) });
  }

  const budget = { steps: 0, maxSteps, exhausted: false };
  const partitions = [];
  const orders = [];
  for (const group of groups.values()) {
    const order = searchPartition(group.operations, spec, budget, group.key);
    if (order === null) {
      const reason = budget.exhausted
        ? `Search budget exhausted after ${budget.steps} node expansions (maxSteps=${maxSteps})`
        : `No legal sequential ordering exists for ${group.key === undefined ? 'the history' : `key ${stableStringify(group.key)}`}`;
      return { linearizable: false, counterexample: structuredClone(group.operations), reason };
    }
    partitions.push(group.operations);
    orders.push(order);
  }
  return { linearizable: true, linearizationOrder: mergePartitionOrders(partitions, orders, completed) };
}

/** @param {HistoryOperation[]} history @param {CheckerOptions | SequentialSpec} [options] */
export function isLinearizable(history, options = {}) {
  return checkLinearizability(history, options).linearizable;
}

/** @param {CompletedOperation} operation @returns {{ changed: boolean, value?: unknown }} */
function completedWrite(operation) {
  switch (operation.type) {
    case 'put':
      return { changed: true, value: operation.arg };
    case 'delete':
      return { changed: operation.result === true, value: null };
    case 'cas':
      return { changed: operation.result === true, value: casValue(operation) };
    default:
      return { changed: false };
  }
}

/**
 * Find reads that cannot observe the latest write completed before invocation.
 * This is a deterministic stale-read witness even when other writes overlap.
 * @param {HistoryOperation[]} history
 * @returns {Array<{ read: CompletedOperation, writes: CompletedOperation[], expectedValues: unknown[], actual: unknown }>}
 */
export function detectStaleReads(history) {
  const operations = normalizeHistory(history, false, false);
  if (!operations.some((operation) => operation.type === 'get')) return [];
  const writesByKey = new Map();
  for (let order = 0; order < operations.length; order += 1) {
    const operation = operations[order];
    const write = completedWrite(operation);
    if (!write.changed) continue;
    const key = stableStringify(operation.key);
    const writes = writesByKey.get(key) ?? [];
    writes.push({ operation, order, value: write.value });
    writesByKey.set(key, writes);
  }
  for (const writes of writesByKey.values()) {
    writes.sort((left, right) => left.operation.completeTime - right.operation.completeTime || left.order - right.order);
  }

  const stale = [];
  for (const read of operations) {
    if (read.type !== 'get') continue;
    const writes = writesByKey.get(stableStringify(read.key));
    if (writes === undefined) continue;
    let low = 0;
    let high = writes.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (writes[middle].operation.completeTime <= read.invokeTime) low = middle + 1;
      else high = middle;
    }
    if (low === 0) continue;
    const latestTime = writes[low - 1].operation.completeTime;
    const latestWrites = [];
    for (let index = low - 1; index >= 0 && writes[index].operation.completeTime === latestTime; index -= 1) {
      latestWrites.push(writes[index]);
    }
    latestWrites.reverse();
    const expectedValues = [];
    for (const write of latestWrites) {
      if (!expectedValues.some((expected) => isDeepStrictEqual(expected, write.value))) expectedValues.push(write.value);
    }
    if (!expectedValues.some((expected) => isDeepStrictEqual(expected, read.result))) {
      stale.push({
        read: structuredClone(read),
        writes: structuredClone(latestWrites.map((write) => write.operation)),
        expectedValues: structuredClone(expectedValues),
        actual: structuredClone(read.result),
      });
    }
  }
  return stale;
}

/**
 * Verify strict single-operation serializability and report mandatory-order
 * stale reads separately. For non-KV specifications this is the linearizability
 * check plus the same real-time precedence witness.
 * @param {HistoryOperation[]} history
 * @param {CheckerOptions | SequentialSpec | 'kv' | 'counter'} [options]
 * @param {CheckerOptions} [extraOptions]
 */
export function checkStrictSerializability(history, options = {}, extraOptions = {}) {
  const result = checkLinearizability(history, options, extraOptions);
  const normalizedOptions = normalizeOptions(options, extraOptions);
  const spec = normalizedOptions.spec ?? kvRegisterSpec;
  const staleReads = spec === 'kv' || spec === kvRegisterSpec || spec.partitionByKey === true
    ? detectStaleReads(history) : [];
  const strictSerializable = result.linearizable && staleReads.length === 0;
  return {
    strictSerializable,
    ok: strictSerializable,
    linearizable: result.linearizable,
    staleReads,
    ...(result.linearizable
      ? { linearizationOrder: result.linearizationOrder }
      : { counterexample: result.counterexample, reason: result.reason }),
  };
}

export const verifyStrictSerializability = checkStrictSerializability;

/** @param {HistoryOperation[]} history */
function visualizationOperations(history) {
  return normalizeHistory(history, true, true).map((operation, index) => ({
    ...operation,
    opId: operation.opId ?? index + 1,
    type: operation.type ?? operation.op ?? 'operation',
    result: Object.hasOwn(operation, 'result') ? operation.result : operation.output,
    ok: operation.ok ?? true,
  }));
}

/** @param {unknown} value */
function operationLabel(value) {
  const operation = /** @type {Record<string, unknown>} */ (value);
  const key = operation.key === undefined ? '' : `(${String(operation.key)})`;
  const outcome = operation.completeTime === null ? 'pending' : operation.ok === false ? 'rejected' : stableStringify(operation.result);
  return `${String(operation.opId)} ${String(operation.type)}${key} ${outcome}`;
}

/**
 * Render an invocation/completion interval timeline as deterministic ASCII.
 * @param {HistoryOperation[]} history
 * @param {{ width?: number }} [options]
 */
export function historyToASCII(history, options = {}) {
  const operations = visualizationOperations(history);
  if (operations.length === 0) return '(empty history)';
  const width = options.width ?? 80;
  assertInteger(width, 'timeline width', 20);
  const minimum = Math.min(...operations.map((operation) => operation.invokeTime));
  const maximum = Math.max(...operations.map((operation) => operation.completeTime ?? operation.invokeTime));
  const span = maximum - minimum;
  const labelWidth = Math.min(36, Math.max(12, ...operations.map((operation) => operationLabel(operation).length)));
  const barWidth = Math.max(10, width - labelWidth - 3);
  const position = (time) => span === 0 ? 0 : Math.round(((time - minimum) / span) * (barWidth - 1));
  const lines = [`Time ${minimum} .. ${maximum}`];
  for (const operation of operations) {
    const start = position(operation.invokeTime);
    const end = position(operation.completeTime ?? maximum);
    const bar = Array.from({ length: barWidth }, () => ' ');
    const first = Math.min(start, end);
    const last = Math.max(start, end);
    for (let index = first; index <= last; index += 1) bar[index] = index === first ? '[' : index === last ? (operation.completeTime === null ? '>' : ']') : '-';
    if (first === last) bar[first] = operation.completeTime === null ? '>' : '|';
    const label = operationLabel(operation);
    lines.push(`${label.slice(0, labelWidth).padEnd(labelWidth)} |${bar.join('')}|`);
  }
  return lines.join('\n');
}

/** @param {unknown} value */
function escapeXML(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

/**
 * Render a standalone, dependency-free SVG invocation/completion timeline.
 * @param {HistoryOperation[]} history
 * @param {{ width?: number, rowHeight?: number, labelWidth?: number }} [options]
 */
export function historyToSVG(history, options = {}) {
  const operations = visualizationOperations(history);
  const width = options.width ?? 1000;
  const rowHeight = options.rowHeight ?? 30;
  const labelWidth = options.labelWidth ?? 260;
  assertInteger(width, 'SVG width', 200);
  assertInteger(rowHeight, 'SVG row height', 10);
  assertInteger(labelWidth, 'SVG label width', 40);
  if (labelWidth >= width - 40) throw new RangeError('SVG label width leaves no timeline space');
  const height = Math.max(70, 45 + operations.length * rowHeight + 20);
  const minimum = operations.length === 0 ? 0 : Math.min(...operations.map((operation) => operation.invokeTime));
  const maximum = operations.length === 0 ? 1 : Math.max(...operations.map((operation) => operation.completeTime ?? operation.invokeTime));
  const span = maximum - minimum;
  const timelineWidth = width - labelWidth - 30;
  const position = (time) => labelWidth + (span === 0 ? 0 : ((time - minimum) / span) * timelineWidth);
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Operation history">`,
    '<title>Operation history</title>',
    '<rect width="100%" height="100%" fill="white"/>',
    `<text x="10" y="22" font-family="monospace" font-size="13">Time ${escapeXML(minimum)} .. ${escapeXML(maximum)}</text>`,
  ];
  if (operations.length === 0) parts.push('<text x="10" y="50" font-family="monospace">(empty history)</text>');
  operations.forEach((operation, index) => {
    const y = 45 + index * rowHeight;
    const start = position(operation.invokeTime);
    const end = position(operation.completeTime ?? maximum);
    const color = operation.completeTime === null ? '#d97706' : operation.ok === false ? '#dc2626' : '#2563eb';
    parts.push(`<g data-op-id="${escapeXML(operation.opId)}">`);
    parts.push(`<text x="10" y="${y + 4}" font-family="monospace" font-size="12">${escapeXML(operationLabel(operation))}</text>`);
    parts.push(`<line x1="${start}" y1="${y}" x2="${Math.max(start, end)}" y2="${y}" stroke="${color}" stroke-width="3"/>`);
    parts.push(`<circle cx="${start}" cy="${y}" r="4" fill="${color}"/>`);
    if (operation.completeTime !== null) parts.push(`<circle cx="${end}" cy="${y}" r="4" fill="${color}"/>`);
    parts.push('</g>');
  });
  parts.push('</svg>');
  return parts.join('\n');
}

export const historyToAscii = historyToASCII;
export const historyToSvg = historyToSVG;

/** @param {HistoryOperation[]} history @param {{ format?: 'ascii' | 'svg', width?: number, rowHeight?: number, labelWidth?: number }} [options] */
export function visualizeHistory(history, options = {}) {
  if ((options.format ?? 'ascii') === 'svg') return historyToSVG(history, options);
  if ((options.format ?? 'ascii') === 'ascii') return historyToASCII(history, options);
  throw new RangeError(`Unknown timeline format: ${String(options.format)}`);
}
