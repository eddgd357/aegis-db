import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CDCConflictError,
  CDCConsumer,
  CDCLog,
  DELETE,
  PUT,
  TX_COMMIT,
} from '../src/cdc/cdc-log.mjs';
import {
  IncrementalMaterializedView,
  MaterializedView,
  recomputeMaterializedView,
} from '../src/cdc/materialized-view.mjs';

/** @param {import('node:test').TestContext} t */
async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'aegis-cdc-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {number} seed */
function randomGenerator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/** @param {any[]} values @param {() => number} random */
function shuffle(values, random) {
  for (let index = values.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [values[index], values[other]] = [values[other], values[index]];
  }
  return values;
}

test('CDCLog sequences all event types and replays from arbitrary LSNs', () => {
  const log = new CDCLog();
  const first = log.put('alpha', { amount: 10 }, { timestamp: 1 });
  const second = log.delete('alpha', { timestamp: 2 });
  const third = log.commitTransaction('tx-1', { timestamp: 3, metadata: { shard: 2 } });

  assert.deepEqual([first.lsn, second.lsn, third.lsn], [1, 2, 3]);
  assert.equal(first.type, PUT);
  assert.equal(second.type, DELETE);
  assert.equal(third.type, TX_COMMIT);
  assert.equal(third.transactionId, 'tx-1');
  assert.deepEqual(log.replay(2).map((event) => event.lsn), [2, 3]);
  assert.deepEqual(log.replay({ fromLsn: 1, toLsn: 2 }).map((event) => event.lsn), [1, 2]);
  assert.deepEqual(log.read({ afterLsn: 1, limit: 1 }).map((event) => event.lsn), [2]);
  assert.deepEqual(log.read({ limit: 0 }), []);
  assert.equal(log.earliestLSN, 1);
  assert.equal(log.lastLSN, 3);
  assert.equal(log.nextLSN, 4);

  const fifth = log.put('later', { value: 5 }, { lsn: 5, timestamp: 5 });
  const fourth = log.put('earlier', { value: 4 }, { lsn: 4, timestamp: 4 });
  assert.deepEqual(log.entries.map((event) => event.lsn), [1, 2, 3, 4, 5]);
  const duplicate = log.ingest({ ...fifth });
  assert.equal(duplicate.applied, false);
  assert.deepEqual(duplicate.event, fifth);
  assert.equal(log.size, 5);
  assert.equal(log.metrics.duplicates, 1);
  assert.throws(() => log.ingest({ ...fourth, value: { value: 99 } }), CDCConflictError);

  const zero = new CDCLog();
  zero.put('zero', { ok: true }, { lsn: 0 });
  assert.deepEqual(zero.replay(0).map((event) => event.lsn), [0]);
  zero.put('nested', { first: 1, second: 2 }, { lsn: 2 });
  assert.equal(zero.ingest({ lsn: 2, type: PUT, key: 'nested', value: { second: 2, first: 1 } }).applied, false);
  assert.equal(zero.append(TX_COMMIT, 'tx-options', { lsn: 3, metadata: { source: 'test' } }).metadata.source, 'test');
});

test('cursor pagination is stable across pages and consumer reads use committed offsets', async () => {
  const log = new CDCLog();
  for (let index = 1; index <= 7; index += 1) log.put(`key-${index}`, { index });

  const first = log.paginate(0, 3);
  assert.deepEqual(first.events.map((event) => event.lsn), [1, 2, 3]);
  assert.equal(first.nextCursor, 3);
  assert.equal(first.hasMore, true);
  const second = log.page(first.nextCursor, 3);
  assert.deepEqual(second.events.map((event) => event.lsn), [4, 5, 6]);
  const third = log.paginate({ cursor: second.nextCursor, limit: 3 });
  assert.deepEqual(third.events.map((event) => event.lsn), [7]);
  assert.equal(third.nextCursor, 7);
  assert.equal(third.hasMore, false);
  assert.deepEqual(log.paginate(third.nextCursor, 3).events, []);

  const consumer = log.createConsumer('workers');
  assert.ok(consumer instanceof CDCConsumer);
  assert.deepEqual(consumer.read(2).map((event) => event.lsn), [1, 2]);
  assert.equal(consumer.ack(2), 2);
  assert.equal(consumer.commit(1), 2, 'offsets never move backwards');
  assert.deepEqual(log.poll('workers', { limit: 2 }).map((event) => event.lsn), [3, 4]);

  const seen = [];
  assert.equal(await consumer.consume((event) => seen.push(event.lsn), { limit: 2 }), 2);
  assert.deepEqual(seen, [3, 4]);
  assert.equal(consumer.offset, 4);
  await assert.rejects(consumer.consume(() => { throw new Error('handler failed'); }), /handler failed/);
  assert.equal(consumer.offset, 4, 'failed events remain uncommitted');
});

test('consumer offsets and the LSN high-water mark survive restart', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'changes.jsonl');
  const log = await CDCLog.open(path, { syncOnWrite: true });
  log.put('a', { version: 1 });
  log.put('b', { version: 1 });
  log.delete('a');
  log.txCommit('tx-restart');
  assert.deepEqual(log.readGroup('analytics', 2).map((event) => event.lsn), [1, 2]);
  log.commit('analytics', 2);
  log.close();

  const reopened = new CDCLog(path);
  assert.equal(reopened.offset('analytics'), 2);
  assert.deepEqual(reopened.consumerGroups(), [{ group: 'analytics', offset: 2 }]);
  assert.deepEqual(reopened.readGroup('analytics').map((event) => event.lsn), [3, 4]);
  assert.equal(reopened.commit('analytics', 4), 4);
  assert.equal(reopened.lastLSN, 4);
  reopened.close();

  const again = new CDCLog({ filePath: path });
  assert.equal(again.offset('analytics'), 4);
  assert.equal(again.readGroup('analytics').length, 0);
  assert.equal(again.put('after-restart', { ok: true }).lsn, 5);
  again.resetConsumer('analytics', 1);
  assert.deepEqual(again.readGroup('analytics').map((event) => event.lsn), [2, 3, 4, 5]);
  again.close();
});

test('out-of-order disk ingestion remains sorted and idempotent after restart', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'out-of-order.jsonl');
  const log = new CDCLog(path);
  log.ingest({ lsn: 5, type: PUT, key: 'a', value: { version: 3 }, timestamp: 50 });
  log.ingest({ lsn: 2, type: PUT, key: 'a', value: { version: 1 }, timestamp: 20 });
  log.ingest({ lsn: 4, type: DELETE, key: 'b', timestamp: 40 });
  log.ingest({ lsn: 1, type: TX_COMMIT, transactionId: 'tx-1', timestamp: 10 });
  log.ingest({ lsn: 3, type: PUT, key: 'b', value: { version: 1 }, timestamp: 30 });
  log.commit('workers', 2);
  assert.deepEqual(log.entries.map((event) => event.lsn), [1, 2, 3, 4, 5]);
  log.close();

  const reopened = new CDCLog(path);
  assert.deepEqual(reopened.entries.map((event) => event.lsn), [1, 2, 3, 4, 5]);
  assert.deepEqual(reopened.readGroup('workers').map((event) => event.lsn), [3, 4, 5]);
  const duplicate = reopened.ingest({
    lsn: 2,
    type: PUT,
    key: 'a',
    value: { version: 1 },
    timestamp: 999,
  });
  assert.equal(duplicate.applied, false);
  assert.equal(duplicate.event.timestamp, 20);
  assert.throws(() => reopened.ingest({
    lsn: 2, type: PUT, key: 'a', value: { version: 99 },
  }), CDCConflictError);
  assert.equal(reopened.put('a', { version: 4 }).lsn, 6);
  assert.deepEqual(reopened.replay(4).map((event) => event.lsn), [4, 5, 6]);
  reopened.close();
});

test('retention trimming preserves requested history and optionally unconsumed events', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'retention.jsonl');
  const log = new CDCLog(path);
  for (let index = 1; index <= 6; index += 1) log.put(`key-${index}`, { index });
  log.commit('slow-consumer', 2);

  assert.deepEqual(log.trim(4, { preserveConsumers: true }), { removed: 2, remaining: 4 });
  assert.deepEqual(log.entries.map((event) => event.lsn), [3, 4, 5, 6]);
  assert.deepEqual(log.trim({ maxEntries: 2 }), { removed: 2, remaining: 2 });
  assert.deepEqual(log.entries.map((event) => event.lsn), [5, 6]);
  log.close();

  const reopened = new CDCLog(path);
  assert.equal(reopened.lastLSN, 6);
  assert.equal(reopened.put('new', { index: 7 }).lsn, 7);
  assert.deepEqual(reopened.replay(6).map((event) => event.lsn), [6, 7]);
  reopened.close();
});

test('key compaction keeps newest mutations, transaction markers, and sequence monotonicity', async (t) => {
  const directory = await temporaryDirectory(t);
  const path = join(directory, 'compacted.jsonl');
  const log = new CDCLog(path);
  log.put('a', { version: 1 });
  log.put('b', { version: 1 });
  log.put('a', { version: 2 });
  log.commitTransaction('tx-1');
  log.delete('b');
  log.put('c', { version: 1 });
  log.delete('c');

  assert.deepEqual(log.compactByKey(), { removed: 3, remaining: 4 });
  assert.deepEqual(log.entries.map((event) => event.lsn), [3, 4, 5, 7]);
  assert.deepEqual(log.compact({ dropDeletes: true }), { removed: 2, remaining: 2 });
  assert.deepEqual(log.entries.map((event) => event.lsn), [3, 4]);
  assert.equal(log.lastLSN, 7);
  log.close();

  const reopened = new CDCLog(path);
  assert.equal(reopened.lastLSN, 7);
  assert.equal(reopened.put('d', { version: 1 }).lsn, 8);
  reopened.trim(100);
  assert.equal(reopened.size, 0);
  reopened.close();
  const empty = new CDCLog(path);
  assert.equal(empty.lastLSN, 8);
  assert.equal(empty.put('e', { version: 1 }).lsn, 9);
  empty.close();
});

test('row materialized views handle filters, projections, updates, deletes, and input isolation', () => {
  const view = new MaterializedView({
    filter: { active: true, amount: { gte: 10 } },
    project: { category: 'category', amount: 'amount', doubled: (row) => row.amount * 2 },
  });
  const original = { active: false, category: 'A', amount: 20, secret: 'hidden' };
  assert.equal(view.apply({ lsn: 1, type: PUT, key: 'row', value: original }), true);
  original.amount = 999;
  assert.equal(view.get('row'), null);
  assert.deepEqual(view.getSource('row'), {
    active: false, category: 'A', amount: 20, secret: 'hidden',
  });
  assert.equal(view.size, 0);

  view.put('row', { active: true, category: 'A', amount: 20, secret: 'hidden' }, 2);
  assert.deepEqual(view.get('row'), { category: 'A', amount: 20, doubled: 40 });
  assert.equal(view.has('row'), true);
  assert.equal(view.size, 1);
  const result = view.get('row');
  result.amount = 1000;
  assert.equal(view.get('row').amount, 20);

  view.put('row', { active: true, category: 'A', amount: 5 }, 3);
  assert.equal(view.get('row'), null);
  assert.equal(view.has('row'), false);
  view.put('row', { active: true, category: 'B', amount: 30 }, 4);
  view.delete('row', 5);
  assert.equal(view.get('row'), null);
  assert.equal(view.getSource('row'), null);
  assert.equal(view.put('row', { active: true, category: 'C', amount: 50 }, 4), false);
  assert.equal(view.put('row', { active: true, category: 'C', amount: 50 }, 6), true);
  assert.deepEqual(view.entries(), [{ key: 'row', value: { category: 'C', amount: 50, doubled: 100 } }]);
  assert.equal(view.apply({ lsn: 7, type: TX_COMMIT, transactionId: 'tx' }), true);
  assert.equal(view.apply({ lsn: 7, type: TX_COMMIT, transactionId: 'tx' }), false);
  assert.equal(view.lastLSN, 7);
});

test('grouped views update count, sum, min, max, and avg across group migration and deletion', () => {
  const view = new IncrementalMaterializedView({
    project: ['region', 'amount'],
    groupBy: 'region',
    aggregates: {
      count: 'count',
      total: { sum: 'amount' },
      minimum: ['min', 'amount'],
      maximum: { op: 'max', field: 'amount' },
      average: { aggregate: 'avg', column: 'amount' },
    },
  });
  view.put('a', { region: 'A', amount: 10 }, 1);
  view.put('b', { region: 'A', amount: 20 }, 2);
  view.put('c', { region: 'B', amount: 5 }, 3);
  assert.deepEqual(view.rows(), [
    { region: 'A', count: 2, total: 30, minimum: 10, maximum: 20, average: 15 },
    { region: 'B', count: 1, total: 5, minimum: 5, maximum: 5, average: 5 },
  ]);

  view.put('a', { region: 'B', amount: 15 }, 4);
  assert.deepEqual(view.rows(), [
    { region: 'A', count: 1, total: 20, minimum: 20, maximum: 20, average: 20 },
    { region: 'B', count: 2, total: 20, minimum: 5, maximum: 15, average: 10 },
  ]);
  view.delete('b', 5);
  assert.deepEqual(view.rows(), [
    { region: 'B', count: 2, total: 20, minimum: 5, maximum: 15, average: 10 },
  ]);
  view.delete('c', 6);
  assert.deepEqual(view.rows(), [
    { region: 'B', count: 1, total: 15, minimum: 15, maximum: 15, average: 15 },
  ]);
  view.delete('a', 7);
  assert.deepEqual(view.state, []);
  assert.equal(view.groupCount, 0);
});

test('min and max stay exact when duplicate extrema move groups or are deleted', () => {
  const view = new MaterializedView({
    groupBy: 'category',
    aggregates: {
      count: 'count',
      min: ['min', 'amount'],
      max: ['max', 'amount'],
    },
  });
  view.put('a', { category: 'A', amount: 10 }, 1);
  view.put('b', { category: 'A', amount: 20 }, 2);
  view.put('c', { category: 'A', amount: 10 }, 3);
  view.put('d', { category: 'A', amount: 30 }, 4);
  view.delete('a', 5);
  assert.deepEqual(view.rows(), [{ category: 'A', count: 3, min: 10, max: 30 }]);

  view.delete('c', 6);
  assert.deepEqual(view.rows(), [{ category: 'A', count: 2, min: 20, max: 30 }]);
  view.put('b', { category: 'B', amount: 5 }, 7);
  assert.deepEqual(view.rows(), [
    { category: 'A', count: 1, min: 30, max: 30 },
    { category: 'B', count: 1, min: 5, max: 5 },
  ]);
  view.delete('d', 8);
  assert.deepEqual(view.rows(), [{ category: 'B', count: 1, min: 5, max: 5 }]);
  view.put('b', { category: 'B', amount: 25 }, 9);
  assert.deepEqual(view.rows(), [{ category: 'B', count: 1, min: 25, max: 25 }]);
  view.delete('b', 10);
  assert.deepEqual(view.rows(), []);
});

test('composite and custom group keys, null numeric values, and declarative aggregates are accurate', () => {
  const composite = new MaterializedView({
    groupBy: ['region', 'category'],
    aggregations: {
      rows: { count: '*' },
      present: { count: 'amount' },
      total: ['sum', 'amount'],
      average: ['avg', 'amount'],
    },
  });
  composite.put(2, { region: 'west', category: 'x', amount: null });
  composite.put(1, { region: 'west', category: 'x', amount: 8 });
  composite.put(3, { region: 'east', category: 'y', amount: 4 });
  assert.deepEqual(composite.rows(), [
    { region: 'east', category: 'y', rows: 1, present: 1, total: 4, average: 4 },
    { region: 'west', category: 'x', rows: 2, present: 1, total: 8, average: 8 },
  ]);
  assert.equal(composite.getSource(2).amount, null);
  assert.throws(() => composite.get(2), /grouped view/i);

  const custom = new MaterializedView({
    groupBy: (row) => ({ bucket: row.amount >= 10 ? 'large' : 'small' }),
    aggregates: { max: ['max', 'amount'], min: ['min', 'amount'] },
  });
  custom.put('a', { amount: 20 });
  custom.put('b', { amount: 2 });
  assert.deepEqual(custom.rows(), [
    { bucket: 'large', max: 20, min: 20 },
    { bucket: 'small', max: 2, min: 2 },
  ]);
});

test('out-of-order and duplicate delivery is idempotent per key', () => {
  const definition = {
    groupBy: 'category',
    aggregates: { count: 'count', total: ['sum', 'amount'], max: ['max', 'amount'] },
  };
  const view = new MaterializedView(definition);
  view.apply({ lsn: 10, type: PUT, key: 'a', value: { category: 'A', amount: 100 } });
  view.apply({ lsn: 20, type: DELETE, key: 'a' });
  assert.equal(view.apply({ lsn: 15, type: PUT, key: 'a', value: { category: 'A', amount: 150 } }), false);
  assert.equal(view.apply({ lsn: 20, type: PUT, key: 'a', value: { category: 'A', amount: 999 } }), false);
  assert.deepEqual(view.rows(), []);

  assert.equal(view.apply({ lsn: 11, type: PUT, key: 'b', value: { category: 'B', amount: 7 } }), true);
  assert.equal(view.apply({ lsn: 21, type: PUT, key: 'a', value: { category: 'A', amount: 12 } }), true);
  assert.equal(view.apply({ lsn: 21, type: PUT, key: 'a', value: { category: 'A', amount: 12 } }), false);
  assert.deepEqual(view.rows(), [
    { category: 'A', count: 1, total: 12, max: 12 },
    { category: 'B', count: 1, total: 7, max: 7 },
  ]);
  assert.equal(view.metrics.duplicates, 2);
  assert.equal(view.metrics.outOfOrder, 1);
  assert.deepEqual(MaterializedView.recompute([
    { lsn: 21, type: PUT, key: 'a', value: { category: 'A', amount: 12 } },
    { lsn: 11, type: PUT, key: 'b', value: { category: 'B', amount: 7 } },
    { lsn: 20, type: DELETE, key: 'a' },
    { lsn: 10, type: PUT, key: 'a', value: { category: 'A', amount: 100 } },
  ], definition).rows(), view.rows());
});

/** @param {Map<string, any>} table */
function batchGroupedState(table) {
  const groups = new Map();
  for (const row of table.values()) {
    if (!row.active) continue;
    const id = JSON.stringify([row.region, row.category]);
    let group = groups.get(id);
    if (group === undefined) {
      group = { region: row.region, category: row.category, count: 0, total: 0, min: null, max: null, average: null };
      groups.set(id, group);
    }
    group.count += 1;
    group.total += row.amount;
    group.min = group.min === null ? row.amount : Math.min(group.min, row.amount);
    group.max = group.max === null ? row.amount : Math.max(group.max, row.amount);
  }
  return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, group]) => ({
    ...group,
    average: group.total / group.count,
  }));
}

test('5,000 mixed events exactly match full batch recomputation without source rescans', { timeout: 30000 }, () => {
  const random = randomGenerator(0xcdc5000);
  const table = new Map();
  const events = [];
  let puts = 0;
  let deletes = 0;
  let filterCalls = 0;
  let projectCalls = 0;
  const definition = {
    filter(row) {
      filterCalls += 1;
      return row.active;
    },
    project(row) {
      projectCalls += 1;
      return {
        region: row.region,
        category: row.category,
        amount: row.amount,
      };
    },
    groupBy: ['region', 'category'],
    aggregates: {
      count: 'count',
      total: ['sum', 'amount'],
      min: ['min', 'amount'],
      max: ['max', 'amount'],
      average: ['avg', 'amount'],
    },
  };
  const incremental = new MaterializedView(definition);

  for (let index = 0; index < 5000; index += 1) {
    const key = `row-${Math.floor(random() * 80)}`;
    const present = table.has(key);
    const choice = random();
    const type = present && choice >= 0.72 ? DELETE : PUT;
    const event = { lsn: index + 1, type, key };
    if (type === PUT) {
      puts += 1;
      event.value = {
        active: random() > 0.22,
        region: `region-${Math.floor(random() * 4)}`,
        category: `category-${Math.floor(random() * 3)}`,
        amount: Math.floor(random() * 601) - 100,
        ignored: index,
      };
      table.set(key, event.value);
    } else {
      deletes += 1;
      table.delete(key);
    }
    events.push(event);
    incremental.apply(event);
    if ((index + 1) % 500 === 0) {
      assert.deepEqual(incremental.rows(), batchGroupedState(table), `state diverged at event ${index + 1}`);
    }
  }

  assert.ok(puts > 3000);
  assert.ok(deletes > 500);
  assert.equal(filterCalls, puts, 'each PUT is filtered once');
  assert.equal(projectCalls, events.filter((event) => event.type === PUT && event.value.active).length);
  const expected = batchGroupedState(table);
  assert.deepEqual(incremental.rows(), expected);
  assert.deepEqual(recomputeMaterializedView(events, {
    filter: (row) => row.active,
    project: ['region', 'category', 'amount'],
    groupBy: ['region', 'category'],
    aggregates: definition.aggregates,
  }), expected);

  const delivered = new MaterializedView({
    filter: (row) => row.active,
    project: ['region', 'category', 'amount'],
    groupBy: ['region', 'category'],
    aggregates: definition.aggregates,
  });
  const shuffled = shuffle([...events], random);
  for (let index = 0; index < shuffled.length; index += 1) {
    delivered.apply(shuffled[index]);
    if (index % 3 === 0) delivered.apply(shuffled[index]);
    if (index % 11 === 0) delivered.apply(shuffled[Math.floor(random() * shuffled.length)]);
  }
  assert.deepEqual(delivered.rows(), expected, 'duplicate and delayed delivery must converge to the same state');
  assert.ok(delivered.metrics.duplicates > 0);
  assert.ok(delivered.metrics.outOfOrder > 0);
});

test('validation rejects malformed events and aggregate definitions', () => {
  const log = new CDCLog();
  assert.throws(() => log.append('UNKNOWN', 'a', {}), RangeError);
  assert.throws(() => log.put('a', undefined), TypeError);
  assert.throws(() => log.put('a', { invalid: Infinity }), TypeError);
  assert.throws(() => log.put('a', {}, { lsn: -1 }), RangeError);
  assert.throws(() => log.paginate(0, 0), RangeError);
  assert.throws(() => log.commit('group', 1), RangeError);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => log.put('a', cyclic), /cycles/i);

  assert.throws(() => new MaterializedView({ groupBy: 'x', aggregates: { bad: 'median' } }), RangeError);
  assert.throws(() => new MaterializedView({ aggregates: { count: 'count' } }), TypeError);
  assert.throws(() => new MaterializedView({ project: [null] }), TypeError);
  const view = new MaterializedView({
    groupBy: 'category',
    aggregates: { total: ['sum', 'amount'] },
  });
  assert.throws(() => view.put('a', { category: 'A', amount: 'not-a-number' }), TypeError);
  assert.deepEqual(view.rows(), [], 'failed events do not partially mutate the view');
  assert.throws(() => view.apply({ type: 'invalid', key: 'a' }), RangeError);
});
