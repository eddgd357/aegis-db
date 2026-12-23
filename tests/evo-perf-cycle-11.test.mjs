import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import {
  decodeColumn,
  deltaDecode,
  deltaEncode,
  encodeColumn,
} from '../src/columnar/encodings.mjs';
import { WindowOperator, evaluateExpression } from '../src/query/executor.mjs';

/** @param {number} seed */
function randomSource(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

/** @param {string} name */
function column(name) {
  return { type: 'ColumnRef', name: { parts: [{ name }] } };
}

/** @param {string} kind @param {number|null} [value=null] */
function bound(kind, value = null) {
  return { kind, value };
}

/** @param {string} kind @param {number|null} [value=null] */
function rangeBound(kind, value = null) {
  return { kind, value: value === null ? null : { type: 'NumberLiteral', value } };
}

/**
 * @param {string} name
 * @param {object} over
 * @param {{ star?: boolean, distinct?: boolean }} [options={}]
 */
function windowCall(name, over, options = {}) {
  const star = options.star ?? false;
  return {
    type: 'FunctionCall',
    name: { parts: [{ name }] },
    args: star ? [] : [column('value')],
    star,
    distinct: options.distinct ?? false,
    over: {
      type: 'WindowSpec',
      partitionBy: [column('grp')],
      orderBy: [{ expression: column('ordering'), direction: 'ASC', nulls: 'LAST' }],
      ...over,
    },
  };
}

/** @param {any[]} values @param {object} expression */
function referenceAggregate(values, expression) {
  const name = expression.name.parts.at(-1).name;
  if (name === 'count' && expression.star) return expression.distinct ? Math.min(values.length, 1) : values.length;
  let present = values.filter((value) => value !== null && value !== undefined);
  if (expression.distinct) present = [...new Set(present)];
  if (name === 'count') return present.length;
  if (present.length === 0) return null;
  if (name === 'sum' || name === 'avg') {
    const sum = present.reduce((total, value) => total + value, 0);
    return name === 'sum' ? sum : sum / present.length;
  }
  if (name === 'min') return present.reduce((best, value) => value < best ? value : best);
  if (name === 'max') return present.reduce((best, value) => value > best ? value : best);
  throw new RangeError(`Unsupported reference aggregate: ${name}`);
}

/** @param {{ columns: object[], rows: Array<Record<string, any>> }} relation @param {object} expression */
function referenceWindow(relation, expression) {
  const partitions = new Map();
  for (let index = 0; index < relation.rows.length; index += 1) {
    const key = relation.rows[index].c1;
    const partition = partitions.get(key) ?? [];
    partition.push(index);
    partitions.set(key, partition);
  }
  const output = new Array(relation.rows.length);
  const spec = expression.over;
  const descending = spec.orderBy[0].direction === 'DESC';
  for (const partition of partitions.values()) {
    const ordered = [...partition].sort((left, right) => {
      const a = relation.rows[left].c2;
      const b = relation.rows[right].c2;
      return (a === b ? 0 : a < b ? -1 : 1) * (descending ? -1 : 1) || left - right;
    });
    const peerGroups = [];
    const peerStarts = [];
    const peerEnds = [];
    for (let position = 0; position < ordered.length; position += 1) {
      const current = relation.rows[ordered[position]].c2;
      const previous = position === 0 ? Symbol('first') : relation.rows[ordered[position - 1]].c2;
      if (position === 0 || current !== previous) {
        peerStarts.push(position);
        if (position > 0) peerEnds.push(position - 1);
      }
      peerGroups.push(peerStarts.length - 1);
    }
    if (ordered.length > 0) peerEnds.push(ordered.length - 1);

    for (let position = 0; position < ordered.length; position += 1) {
      const frame = spec.frame;
      let first;
      let last;
      if (frame.unit === 'RANGE') {
        const current = relation.rows[ordered[position]].c2;
        const offsetValue = (boundary) => Number(boundary.value?.value ?? boundary.value);
        const resolveOffset = (boundary) => boundary.kind === 'PRECEDING'
          ? current - offsetValue(boundary)
          : current + offsetValue(boundary);
        if (frame.start.kind === 'UNBOUNDED PRECEDING') first = 0;
        else if (frame.start.kind === 'CURRENT ROW') first = peerStarts[peerGroups[position]];
        else {
          const boundary = resolveOffset(frame.start);
          first = ordered.findIndex((index) => relation.rows[index].c2 >= boundary);
          if (first < 0) first = ordered.length;
        }
        if (frame.end.kind === 'UNBOUNDED FOLLOWING') last = ordered.length - 1;
        else if (frame.end.kind === 'CURRENT ROW') last = peerEnds[peerGroups[position]];
        else {
          const boundary = resolveOffset(frame.end);
          last = -1;
          for (let index = 0; index < ordered.length; index += 1) {
            if (relation.rows[ordered[index]].c2 <= boundary) last = index;
          }
        }
      } else {
        const groups = frame.unit === 'GROUPS';
        const current = groups ? peerGroups[position] : position;
        const final = (groups ? peerStarts.length : ordered.length) - 1;
        const resolve = (boundary) => {
          if (boundary.kind === 'UNBOUNDED PRECEDING') return 0;
          if (boundary.kind === 'UNBOUNDED FOLLOWING') return final;
          if (boundary.kind === 'CURRENT ROW') return current;
          const offset = Number(boundary.value);
          return boundary.kind === 'PRECEDING' ? current - offset : current + offset;
        };
        first = Math.max(0, Math.ceil(resolve(frame.start)));
        last = Math.min(final, Math.floor(resolve(frame.end)));
        if (groups) {
          first = peerStarts[first] ?? ordered.length;
          last = peerEnds[last] ?? -1;
        }
      }

      const selected = [];
      for (let candidate = first; candidate <= last; candidate += 1) {
        const rowIndex = ordered[candidate];
        if (frame.exclusion === 'CURRENT ROW' && candidate === position) continue;
        if (frame.exclusion === 'GROUP' && peerGroups[candidate] === peerGroups[position]) continue;
        if (frame.exclusion === 'TIES' && candidate !== position
          && peerGroups[candidate] === peerGroups[position]) continue;
        selected.push(relation.rows[rowIndex].c3);
      }
      output[ordered[position]] = referenceAggregate(selected, expression);
    }
  }
  return output;
}

/** @param {number[]} values @param {number} width */
function referencePackSafeIntegers(values, width) {
  const output = new Uint8Array(Math.ceil(values.length * width / 8));
  let position = 0;
  for (const value of values) {
    for (let bit = 0; bit < width; bit += 1) {
      if (Math.floor(value / 2 ** bit) % 2 === 1) output[position >>> 3] |= 1 << (position & 7);
      position += 1;
    }
  }
  return output;
}

/** @param {number[]} input */
function referenceDeltaEncode(input) {
  if (input.length === 0) {
    const empty = new Uint8Array(24);
    empty.set([0x41, 0x47, 0x44, 0x42]);
    empty[4] = 1;
    return empty;
  }
  const deltas = new BigInt64Array(input.length - 1);
  let minimum = 0n;
  let previous = BigInt(input[0]);
  for (let index = 1; index < input.length; index += 1) {
    const current = BigInt(input[index]);
    const delta = current - previous;
    deltas[index - 1] = delta;
    if (index === 1 || delta < minimum) minimum = delta;
    previous = current;
  }
  const adjusted = new Array(deltas.length);
  let maximum = 0n;
  for (let index = 0; index < deltas.length; index += 1) {
    const value = deltas[index] - minimum;
    adjusted[index] = Number(value);
    if (value > maximum) maximum = value;
  }
  const width = maximum === 0n ? 0 : maximum.toString(2).length;
  const packed = referencePackSafeIntegers(adjusted, width);
  const output = new Uint8Array(24 + packed.length);
  output.set([0x41, 0x47, 0x44, 0x42]);
  output[4] = 1;
  output[5] = width;
  const view = new DataView(output.buffer);
  view.setUint32(8, input.length, true);
  view.setInt32(12, input[0], true);
  view.setBigInt64(16, minimum, true);
  output.set(packed, 24);
  return output;
}

/** @param {number[]} values */
function median(values) {
  return values.sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

test('cumulative window aggregates match independent frames and evaluate each argument once per row', async () => {
  const relation = {
    columns: [
      { name: 'id', key: 'c0' },
      { name: 'grp', key: 'c1' },
      { name: 'ordering', key: 'c2' },
      { name: 'value', key: 'c3' },
    ],
    rows: [
      { c0: 1, c1: 'a', c2: 1, c3: 10 },
      { c0: 2, c1: 'b', c2: 1, c3: 3 },
      { c0: 3, c1: 'a', c2: 1, c3: null },
      { c0: 4, c1: 'b', c2: 2, c3: 3 },
      { c0: 5, c1: 'a', c2: 1, c3: 10 },
      { c0: 6, c1: 'b', c2: 2, c3: null },
      { c0: 7, c1: 'a', c2: 2, c3: -5 },
      { c0: 8, c1: 'b', c2: 4, c3: 8 },
    ],
  };
  const definitions = [
    ['sum', {}],
    ['sum', { distinct: true }],
    ['avg', {}],
    ['count', {}],
    ['count', { star: true }],
    ['count', { distinct: true }],
  ];
  for (const unit of ['ROWS', 'GROUPS', 'RANGE']) {
    const functions = definitions.map(([name, options]) => windowCall(name, {
      frame: {
        type: 'WindowFrame',
        unit,
        start: bound('UNBOUNDED PRECEDING'),
        end: bound('CURRENT ROW'),
        exclusion: 'NO OTHERS',
      },
    }, options));
    const result = await new WindowOperator(relation, functions, evaluateExpression).collect();
    for (let functionIndex = 0; functionIndex < functions.length; functionIndex += 1) {
      assert.deepEqual(
        result.rows.map((row) => row[`w${functionIndex}`]),
        referenceWindow(relation, functions[functionIndex]),
        `${unit} ${definitions[functionIndex][0]} ${JSON.stringify(definitions[functionIndex][1])}`,
      );
    }

    let evaluations = 0;
    const argument = column('value');
    const expression = windowCall('sum', {
      frame: {
        type: 'WindowFrame', unit,
        start: bound('UNBOUNDED PRECEDING'), end: bound('CURRENT ROW'), exclusion: null,
      },
    });
    expression.args = [argument];
    const counted = await new WindowOperator(relation, [expression], (node, row, columns) => {
      if (node === argument) evaluations += 1;
      return evaluateExpression(node, row, columns);
    }).collect();
    assert.equal(evaluations, relation.rows.length, unit);
    assert.deepEqual(counted.rows.map((row) => row.w0), referenceWindow(relation, expression));
  }
});

test('GROUPS and RANGE frames match randomized models including empty and descending ranges', async () => {
  const directed = {
    columns: [
      { name: 'id', key: 'c0' }, { name: 'grp', key: 'c1' },
      { name: 'ordering', key: 'c2' }, { name: 'value', key: 'c3' },
    ],
    rows: [0, 0, 1, 2].map((value, index) => ({ c0: index, c1: 'a', c2: value, c3: index + 1 })),
  };
  const beyond = windowCall('sum', {
    frame: {
      type: 'WindowFrame', unit: 'GROUPS',
      start: bound('FOLLOWING', 2), end: bound('FOLLOWING', 3), exclusion: 'NO OTHERS',
    },
  });
  const directedResult = await new WindowOperator(directed, [beyond], evaluateExpression).collect();
  assert.deepEqual(directedResult.rows.map((row) => row.w0), referenceWindow(directed, beyond));
  assert.deepEqual(directedResult.rows.map((row) => row.w0), [4, 4, null, null]);

  const random = randomSource(0xca11);
  for (let round = 0; round < 24; round += 1) {
    const relation = {
      columns: directed.columns,
      rows: Array.from({ length: 32 }, (_, index) => ({
        c0: index,
        c1: `g${Math.floor(random() * 3)}`,
        c2: Math.floor(random() * 12),
        c3: random() < 0.2 ? null : Math.floor(random() * 101) - 50,
      })),
    };
    for (const direction of ['ASC', 'DESC']) {
      const orderBy = [{ expression: column('ordering'), direction, nulls: 'LAST' }];
      const frames = [
        { unit: 'GROUPS', start: bound('FOLLOWING', 2), end: bound('FOLLOWING', 3), exclusion: 'NO OTHERS' },
        { unit: 'GROUPS', start: bound('PRECEDING', 1), end: bound('FOLLOWING', 1), exclusion: 'CURRENT ROW' },
        { unit: 'GROUPS', start: bound('CURRENT ROW'), end: bound('UNBOUNDED FOLLOWING'), exclusion: 'TIES' },
        { unit: 'ROWS', start: bound('PRECEDING', 2), end: bound('FOLLOWING', 1), exclusion: 'GROUP' },
        { unit: 'RANGE', start: rangeBound('PRECEDING', 3), end: rangeBound('FOLLOWING', 2), exclusion: 'NO OTHERS' },
        { unit: 'RANGE', start: rangeBound('CURRENT ROW'), end: rangeBound('FOLLOWING', 4), exclusion: 'CURRENT ROW' },
        { unit: 'RANGE', start: rangeBound('PRECEDING', 2), end: rangeBound('CURRENT ROW'), exclusion: 'TIES' },
      ];
      const names = ['sum', 'avg', 'count', 'sum', 'sum', 'avg', 'count'];
      const functions = frames.map((frame, index) => windowCall(names[index], {
        orderBy,
        frame: { type: 'WindowFrame', ...frame },
      }, { star: names[index] === 'count', distinct: index === 2 }));
      const result = await new WindowOperator(relation, functions, evaluateExpression).collect();
      for (let functionIndex = 0; functionIndex < functions.length; functionIndex += 1) {
        assert.deepEqual(
          result.rows.map((row) => row[`w${functionIndex}`]),
          referenceWindow(relation, functions[functionIndex]),
          `round ${round}, ${direction}, function ${functionIndex}: ${JSON.stringify(relation.rows)}`,
        );
      }
    }
  }
});

test('delta streams remain byte-identical while column codecs preserve every type and input form', () => {
  const random = randomSource(0xda17a);
  const sequences = [
    [], [0], [-0x80000000], [0x7fffffff],
    [-0x80000000, 0x7fffffff, -0x80000000, 0, -1, 1],
    [5, 5, 5, 5, 5], [10, 9, 8, 7, 6, 5],
  ];
  for (let round = 0; round < 100; round += 1) {
    const length = Math.floor(random() * 300);
    sequences.push(Array.from({ length }, () => Math.floor(random() * 0x100000000) - 0x80000000));
  }
  for (const values of sequences) {
    const before = [...values];
    const expected = referenceDeltaEncode(values);
    const actual = deltaEncode(values);
    assert.deepEqual(actual, expected);
    assert.deepEqual(deltaDecode(actual), values);
    assert.deepEqual(deltaDecode(expected), values);
    assert.deepEqual(values, before);
    assert.deepEqual(deltaEncode(values.values()), expected);
  }
  assert.throws(() => deltaEncode([1, null, 2]), /does not accept null/u);
  const malformed = deltaEncode([1, 2, 4, 8]);
  malformed[malformed.length - 1] |= 0x80;
  assert.throws(() => deltaDecode(malformed), /padding bits/u);

  const cases = [
    ['int32', [null, 0, -0, 1, -1, -0x80000000, 0x7fffffff, undefined]],
    ['float64', [null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0, 0, 1.5]],
    ['string', [null, '', 'ascii', '🚀', 'e\u0301', '__proto__', undefined]],
    ['bool', [null, true, false, true, undefined, false]],
  ];
  for (const [type, values] of cases) {
    const before = structuredClone(values);
    const expectedValues = values.map((value) => {
      if (value === null || value === undefined) return null;
      if (type === 'int32' && Object.is(value, -0)) return 0;
      return value;
    });
    for (const encoding of ['plain', 'rle', 'dictionary', 'auto']) {
      const fromArray = encodeColumn(values, type, encoding);
      const fromGenerator = encodeColumn((function* () { yield* values; })(), type, encoding);
      assert.deepEqual(fromArray, fromGenerator, `${type}/${encoding}`);
      const decoded = decodeColumn(fromArray, type);
      assert.deepEqual(decodeColumn(fromGenerator, type), decoded);
      assert.deepEqual(decoded, expectedValues, `${type}/${encoding}`);
      assert.deepEqual(values, before);
    }
    const allNull = encodeColumn([null, undefined, null], type, 'auto');
    assert.deepEqual(decodeColumn(allNull, type), [null, null, null]);
  }
  const deltaColumn = encodeColumn([1, 3, 2, 8, -4], 'int32', 'delta');
  assert.deepEqual(decodeColumn(deltaColumn, 'int32'), [1, 3, 2, 8, -4]);
});

test('Cycle 11 microbenchmark reports cumulative windows, column preparation, and delta encoding', async (t) => {
  const rows = Array.from({ length: 3000 }, (_, index) => ({ c0: index, c1: 'all', c2: index, c3: index % 17 }));
  const relation = {
    columns: [
      { name: 'id', key: 'c0' }, { name: 'grp', key: 'c1' },
      { name: 'ordering', key: 'c2' }, { name: 'value', key: 'c3' },
    ],
    rows,
  };
  const expression = windowCall('sum', {
    partitionBy: [],
    frame: {
      type: 'WindowFrame', unit: 'ROWS',
      start: bound('UNBOUNDED PRECEDING'), end: bound('CURRENT ROW'), exclusion: 'NO OTHERS',
    },
  });
  const windowTimes = [];
  for (let round = 0; round < 7; round += 1) {
    const started = performance.now();
    await new WindowOperator(relation, [expression], evaluateExpression).collect();
    windowTimes.push(performance.now() - started);
  }

  const values = Array.from({ length: 50_000 }, (_, index) => (index * 7919) % 200_000 - 100_000);
  const columnTimes = [];
  for (let round = 0; round < 7; round += 1) {
    const started = performance.now();
    encodeColumn(values, 'int32');
    columnTimes.push(performance.now() - started);
  }

  const random = randomSource(0xca12);
  const deltaValues = Array.from({ length: 30_000 }, () => Math.floor(random() * 2_000_000) - 1_000_000);
  const legacyTimes = [];
  const streamingTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    referenceDeltaEncode(deltaValues);
    legacyTimes.push(performance.now() - started);
    started = performance.now();
    deltaEncode(deltaValues);
    streamingTimes.push(performance.now() - started);
  }

  t.diagnostic(`3,000-row cumulative SUM window: ${median(windowTimes).toFixed(3)} ms`);
  t.diagnostic(`50,000-value automatic int32 column encode: ${median(columnTimes).toFixed(3)} ms`);
  t.diagnostic(`30,000-value delta encode, temporary arrays / direct stream: ${median(legacyTimes).toFixed(3)} / ${median(streamingTimes).toFixed(3)} ms`);
});
