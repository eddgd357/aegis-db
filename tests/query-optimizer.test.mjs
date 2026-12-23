import test from 'node:test';
import assert from 'node:assert/strict';

import { parseExpression } from '../src/query/sql-parser.mjs';
import {
  Aggregate,
  CBO,
  Catalog,
  CatalogError,
  CardinalityEstimator,
  CostBasedOptimizer,
  CteRef,
  EquiDepthHistogram,
  Filter,
  Join,
  Limit,
  LogicalPlanner,
  PlanNode,
  Project,
  QueryOptimizer,
  QueryPlannerError,
  RBO,
  RuleBasedOptimizer,
  Scan,
  SchemaRegistry,
  Sort,
  TopN,
  Union,
  Values,
  Window,
  collectColumnRefs,
  estimateCardinality,
  estimatePredicateSelectivity,
  explainPlan,
  foldExpression,
  optimizePlan,
  optimizeQuery,
  planChildren,
  planQuery,
  splitConjuncts,
} from '../src/query/optimizer.mjs';

function approximately(actual, expected, tolerance = 0.002) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);
}

function nodes(plan, type = null) {
  const result = [];
  const visit = (node) => {
    if (type === null || node.type === type) result.push(node);
    for (const child of planChildren(node)) visit(child);
  };
  visit(plan);
  return result;
}

function one(plan, type) {
  const matches = nodes(plan, type);
  assert.equal(matches.length, 1, `expected one ${type}, got ${matches.length}`);
  return matches[0];
}

function makeCatalog() {
  return new Catalog([
    {
      name: 'users',
      rowCount: 100,
      primaryKey: ['id'],
      columns: {
        id: { type: 'INTEGER', values: Array.from({ length: 100 }, (_, index) => index + 1) },
        region: { type: 'TEXT', distinctCount: 4, nullFraction: 0.1 },
        active: { type: 'BOOLEAN', distinctCount: 2 },
        name: { type: 'TEXT', distinctCount: 100 },
      },
    },
    {
      name: 'orders',
      rowCount: 1000,
      indexes: [{ name: 'orders_user_idx', columns: ['user_id'] }],
      columns: {
        id: { type: 'INTEGER', distinctCount: 1000 },
        user_id: {
          type: 'INTEGER',
          values: Array.from({ length: 1000 }, (_, index) => index % 100 + 1),
        },
        total: {
          type: 'DOUBLE',
          values: Array.from({ length: 1000 }, (_, index) => index + 0.5),
          bucketCount: 10,
        },
      },
    },
    {
      name: 'sales',
      rowCount: 400,
      columns: {
        id: { type: 'INTEGER', distinctCount: 400 },
        region: { type: 'TEXT', distinctCount: 4 },
        active: { type: 'BOOLEAN', distinctCount: 2 },
        amount: { type: 'DOUBLE', distinctCount: 350 },
      },
    },
    {
      name: 'backup',
      rowCount: 50,
      columns: { id: { type: 'INTEGER' }, region: { type: 'TEXT' } },
    },
  ]);
}

test('equi-depth histogram balances uniform data and estimates every operator', () => {
  const values = Array.from({ length: 1000 }, (_, index) => index + 1);
  const histogram = EquiDepthHistogram.fromValues(values, 10);
  assert.equal(histogram.buckets.length, 10);
  assert.equal(histogram.totalCount, 1000);
  assert.equal(histogram.rowCount, 1000);
  assert.equal(histogram.nullCount, 0);
  assert.deepEqual(histogram.frequencies, Array(10).fill(100));
  assert.equal(histogram.boundaries.length, 10);
  assert.equal(histogram.bucketBoundaries, histogram.boundaries);
  assert.equal(histogram.estimateNDV(), 1000);
  assert.equal(histogram.estimateDistinct(), 1000);
  assert.equal(histogram.ndv, 1000);

  approximately(histogram.selectivity('=', 42), 0.001);
  approximately(histogram.selectivity('!=', 42), 0.999);
  approximately(histogram.selectivity('<', 500), 0.499, 0.002);
  approximately(histogram.selectivity('<=', 500), 0.5);
  approximately(histogram.selectivity('>', 500), 0.5);
  approximately(histogram.selectivity('>=', 500), 0.501);
  approximately(histogram.selectivity('BETWEEN', 100, 199), 0.1);
  approximately(histogram.selectivity('NOT BETWEEN', 100, 199), 0.9);
  approximately(histogram.selectivity('IN', [1, 2, 2, 500, null]), 0.003);
  approximately(histogram.getSelectivity('GE', 901), 0.1);
  approximately(histogram.estimateSelectivity('LE', 100), 0.1);
  assert.equal(histogram.equals(null), 0);
  assert.equal(histogram.equals(-10), 0);
  assert.equal(histogram.between(20, 10), 0);
  assert.equal(histogram.lessThan(0), 0);
  assert.equal(histogram.greaterThan(2000), 0);
  assert.throws(() => histogram.selectivity('LIKE', 'x'), /Unsupported histogram operator/);
});

test('histogram preserves heavy-hitter frequencies and handles nulls and empty input', () => {
  const values = [...Array(900).fill(0), ...Array.from({ length: 100 }, (_, index) => index + 1), null, undefined];
  const histogram = new EquiDepthHistogram(values, 8);
  assert.equal(histogram.rowCount, 1002);
  assert.equal(histogram.totalCount, 1000);
  assert.equal(histogram.nullCount, 2);
  assert.equal(histogram.estimateNDV(), 101);
  assert.ok(histogram.buckets.every((bucket) => bucket.lower <= bucket.upper));
  approximately(histogram.equals(0), 0.9);
  approximately(histogram.equals(50), 0.001);
  approximately(histogram.between(0, 0), 0.9);
  approximately(histogram.in([0, 1, 100]), 0.902);
  assert.equal(histogram.greaterThan(100), 0);

  const empty = new EquiDepthHistogram([null, null], 4);
  assert.equal(empty.totalCount, 0);
  assert.equal(empty.nullCount, 2);
  assert.equal(empty.estimateNDV(), 0);
  assert.equal(empty.selectivity('<', 10), 0);
  assert.throws(() => new EquiDepthHistogram([], 0), /positive integer/);
});

test('histogram supports serialized buckets, NDV estimation, strings, and validation', () => {
  const histogram = EquiDepthHistogram.fromBuckets([
    { lower: 0, upper: 10, frequency: 40, distinctCount: 4 },
    { lower: 11, upper: 20, frequency: 60, ndv: 6 },
  ], { nullCount: 10 });
  assert.equal(histogram.totalCount, 100);
  assert.equal(histogram.rowCount, 110);
  assert.equal(histogram.nullCount, 10);
  assert.equal(histogram.estimateNDV(), 10);
  approximately(histogram.equals(5), 0.1);
  approximately(histogram.in([5, 15]), 0.2);
  assert.ok(histogram.between(5, 15) > 0);
  assert.ok(histogram.between(5, 15) <= 1);

  const strings = new EquiDepthHistogram(['a', 'b', 'c', 'd'], 2);
  assert.equal(strings.estimateNDV(), 4);
  assert.equal(strings.equals('c'), 0.25);
  assert.ok(strings.between('a', 'c') >= 0.5);
  assert.throws(() => EquiDepthHistogram.fromBuckets([{ lower: 2, upper: 1, frequency: 1 }]), /ordered/);
  assert.throws(() => new EquiDepthHistogram({}), /requires values or bucket/);
});

test('catalog registers schemas, statistics, primary keys, and indexes', () => {
  const catalog = makeCatalog();
  assert.ok(catalog instanceof SchemaRegistry);
  assert.equal(catalog.getTable('USERS').rowCount, 100);
  assert.equal(catalog.requireTable('users').columns.length, 4);
  assert.equal(catalog.getColumn('users', 'ID').type, 'INTEGER');
  assert.equal(catalog.getColumn('users', 'id').distinctCount, 100);
  assert.equal(catalog.getColumn('users', 'region').nullFraction, 0.1);
  assert.ok(catalog.getColumn('orders', 'total').histogram instanceof EquiDepthHistogram);
  assert.equal(catalog.getTable('orders').indexes[0].name, 'orders_user_idx');
  assert.equal(catalog.hasTable('missing'), false);

  catalog.addIndex('sales', { name: 'sales_region_idx', columns: ['region'] });
  assert.equal(catalog.getTable('sales').indexes.at(-1).name, 'sales_region_idx');
  catalog.registerIndex('sales', 'id');
  const updated = catalog.setColumnStatistics('sales', 'amount', {
    nullFraction: 0.25,
    distinctCount: 200,
    histogram: Array.from({ length: 100 }, (_, index) => index),
  });
  assert.equal(updated.nullFraction, 0.25);
  assert.equal(updated.distinctCount, 200);
  assert.ok(updated.histogram instanceof EquiDepthHistogram);
  assert.throws(() => catalog.addTable({ name: 'users' }), CatalogError);
  assert.throws(() => catalog.requireTable('missing'), /Unknown table/);
  assert.throws(() => catalog.addIndex('users', ['id']), TypeError);
  assert.throws(() => new Catalog({ bad: { primaryKey: ['missing'], columns: ['id'] } }), /primary-key/);
});

test('planner builds relational plans for SELECT, grouping, windows, CTEs, and set operations', () => {
  const catalog = makeCatalog();
  const singleton = planQuery('SELECT 1 AS one');
  assert.ok(singleton instanceof Project);
  assert.ok(singleton.input instanceof Values);
  assert.equal(singleton.schema[0].name, 'one');

  const aggregate = planQuery(`SELECT region, count(*) AS n FROM sales
    WHERE active = TRUE GROUP BY region HAVING count(*) > 1 ORDER BY n DESC LIMIT 5`, catalog);
  assert.ok(aggregate instanceof Limit);
  assert.ok(aggregate.input instanceof Sort);
  assert.ok(aggregate.input.input instanceof Project);
  assert.ok(aggregate.input.input.input instanceof Filter);
  assert.ok(aggregate.input.input.input.input instanceof Aggregate);
  assert.equal(aggregate.input.input.input.input.groupBy.length, 1);
  assert.equal(aggregate.input.input.input.input.aggregates.length, 1);

  const windowed = planQuery(`WITH active_sales AS (
      SELECT id, region FROM sales WHERE active = TRUE
    ) SELECT region, sum(id) OVER (PARTITION BY region) AS running FROM active_sales
    UNION ALL SELECT region, id FROM backup ORDER BY region LIMIT 3`, catalog);
  assert.ok(windowed instanceof Limit);
  const union = one(windowed, 'Union');
  assert.equal(union.operator, 'UNION');
  assert.equal(union.all, true);
  assert.ok(one(windowed, 'Window') instanceof Window);
  assert.ok(one(windowed, 'CteRef') instanceof CteRef);
  assert.equal(one(windowed, 'CteRef').name, 'active_sales');
  assert.ok(one(windowed, 'CteRef').definition instanceof PlanNode);

  const joins = planQuery('SELECT u.id, o.id FROM users u LEFT JOIN orders o USING (id)', catalog);
  const join = one(joins, 'Join');
  assert.equal(join.joinType, 'left');
  assert.equal(splitConjuncts(join.condition).length, 1);
  assert.equal(collectColumnRefs(join.condition).length, 2);
});

test('planner expands stars and validates unknown and ambiguous references only with a catalog', () => {
  const catalog = makeCatalog();
  const planner = new LogicalPlanner(catalog);
  const plan = planner.plan('SELECT u.* FROM users u ORDER BY id');
  const project = one(plan, 'Project');
  assert.equal(project.expressions.length, 4);
  assert.deepEqual(project.schema.map((column) => column.name), ['id', 'region', 'active', 'name']);
  assert.doesNotThrow(() => planQuery('SELECT anything FROM imaginary'));
  assert.throws(() => planner.plan('SELECT missing FROM users'), /Unknown column/);
  assert.throws(() => planner.plan('SELECT id FROM missing'), /Unknown table/);
  assert.throws(() => planner.plan(`SELECT id FROM users u JOIN orders o ON u.id = o.user_id`), /Ambiguous column/);
  assert.throws(() => planner.plan('DELETE FROM users'), QueryPlannerError);
});

test('constant folding implements arithmetic, comparisons, and SQL boolean/null simplification', () => {
  const number = foldExpression(parseExpression('1 + 2 * 3'));
  assert.deepEqual(number, { type: 'NumberLiteral', value: 7, raw: '7' });
  assert.equal(foldExpression(parseExpression('10 / 4')).value, 2.5);
  assert.equal(foldExpression(parseExpression('10 / 0')).operator, '/');
  assert.equal(foldExpression(parseExpression("'a' || 'b'")).value, 'ab');
  assert.equal(foldExpression(parseExpression('-(-5)')).value, 5);
  assert.equal(foldExpression(parseExpression('2 < 3 AND TRUE')).value, true);
  assert.equal(foldExpression(parseExpression('TRUE AND p')).name.parts[0].name, 'p');
  assert.equal(foldExpression(parseExpression('FALSE AND p')).value, false);
  assert.equal(foldExpression(parseExpression('FALSE OR p')).name.parts[0].name, 'p');
  assert.equal(foldExpression(parseExpression('TRUE OR p')).value, true);
  assert.equal(foldExpression(parseExpression('NOT FALSE')).value, true);
  assert.equal(foldExpression(parseExpression('NOT NULL')).type, 'NullLiteral');
  assert.equal(foldExpression(parseExpression('NULL = 1')).type, 'NullLiteral');
  assert.equal(foldExpression(parseExpression('NULL IS NULL')).value, true);
  assert.equal(foldExpression(parseExpression('2 BETWEEN 1 AND 3')).value, true);
  assert.equal(foldExpression(parseExpression('2 NOT IN (1, 3)')).value, true);
  assert.equal(foldExpression(parseExpression('2 IN (1, NULL)')).type, 'NullLiteral');
  assert.equal(foldExpression(parseExpression("CASE WHEN FALSE THEN 1 WHEN TRUE THEN 2 ELSE 3 END")).value, 2);
  assert.equal(foldExpression(parseExpression("CASE 2 WHEN 1 THEN 'a' WHEN 2 THEN 'b' END")).value, 'b');
  assert.equal(foldExpression(parseExpression("CAST('12' AS INTEGER)")).value, 12);
});

test('RBO reaches a fixed point, eliminates dead filters, and records a rule trace', () => {
  const rbo = new RuleBasedOptimizer();
  const folded = rbo.optimize(planQuery('SELECT id FROM users WHERE 1 + 2 = 3 AND TRUE AND id = 4'));
  const filter = one(folded, 'Filter');
  assert.equal(filter.predicate.operator, '=');
  assert.ok(rbo.trace.some((entry) => entry.rule === 'ConstantFolding'));
  assert.ok(rbo.iterations >= 2);
  assert.ok(rbo.formatTrace()[0].startsWith('iteration 1:'));
  assert.ok(rbo instanceof RBO);

  const dead = rbo.optimize(planQuery('SELECT id FROM users WHERE FALSE AND id = 4'));
  assert.ok(dead.input instanceof Values);
  assert.equal(dead.input.rows.length, 0);
  assert.ok(rbo.trace.some((entry) => entry.rule === 'DeadFilterElimination'));

  const once = explainPlan(folded);
  const secondPass = new RuleBasedOptimizer();
  assert.equal(explainPlan(secondPass.optimize(folded)), once);
  assert.equal(secondPass.iterations, 1);
});

test('predicate pushdown maps project aliases and splits conjuncts into join inputs', () => {
  const rbo = new RuleBasedOptimizer();
  const catalog = makeCatalog();
  const logical = planQuery(`SELECT u.id, o.id AS order_id FROM users u
    JOIN orders o ON u.id = o.user_id
    WHERE u.active = TRUE AND o.total > 100 AND u.id = o.user_id`, catalog);
  const optimized = rbo.optimize(logical);
  const join = one(optimized, 'Join');
  assert.ok(join.left instanceof Filter);
  assert.ok(join.right instanceof Filter);
  assert.match(join.left.predicate.right.type, /BooleanLiteral/);
  assert.equal(join.right.predicate.operator, '>');
  assert.ok(splitConjuncts(join.condition).every((predicate) => predicate.operator === '='));
  assert.ok(rbo.trace.some((entry) => entry.rule === 'PredicatePushdownIntoJoin'));

  const projected = planQuery('SELECT id AS user_id FROM users', catalog);
  const filtered = new Filter(projected, parseExpression('user_id = 7 AND id < 20'));
  const pushed = rbo.optimize(filtered);
  const project = one(pushed, 'Project');
  assert.ok(project.input instanceof Filter);
  assert.equal(splitConjuncts(project.input.predicate).length, 2);
  assert.ok(splitConjuncts(project.input.predicate).every((predicate) => predicate.left.name.parts[0].name === 'id'));
  assert.ok(rbo.trace.some((entry) => entry.rule === 'PredicatePushdownThroughProject'));
});

test('outer join pushdown preserves null-supplying side semantics', () => {
  const catalog = makeCatalog();
  const optimized = new RuleBasedOptimizer().optimize(planQuery(`SELECT u.id FROM users u
    LEFT JOIN orders o ON u.id = o.user_id
    WHERE u.active = TRUE AND o.total > 10`, catalog));
  const join = one(optimized, 'Join');
  assert.ok(join.left instanceof Filter);
  assert.ok(join.right instanceof Scan);
  const filter = nodes(optimized, 'Filter').find((candidate) => candidate.input === join);
  assert.ok(filter instanceof Filter);
  assert.equal(filter.predicate.operator, '>');
});

test('aggregate pushdown allows grouping predicates but retains HAVING aggregates', () => {
  const catalog = makeCatalog();
  const optimized = new RuleBasedOptimizer().optimize(planQuery(`SELECT region, count(*) AS n FROM sales
    GROUP BY region HAVING region = 'west' AND count(*) > 2`, catalog));
  const aggregate = one(optimized, 'Aggregate');
  assert.ok(aggregate.input instanceof Filter);
  assert.equal(aggregate.input.predicate.left.name.parts[0].name, 'region');
  const having = one(optimized, 'Project').input;
  assert.ok(having instanceof Filter);
  assert.equal(having.predicate.operator, '>');
});

test('projection pruning removes unused expressions and scan columns without losing output', () => {
  const catalog = makeCatalog();
  const optimized = new RuleBasedOptimizer().optimize(planQuery(`SELECT u.id FROM users u
    JOIN orders o ON o.user_id = u.id WHERE o.total > 100 ORDER BY u.id LIMIT 4`, catalog));
  assert.ok(optimized instanceof TopN);
  const project = one(optimized, 'Project');
  assert.equal(project.expressions.length, 1);
  const users = nodes(optimized, 'Scan').find((scan) => scan.table === 'users');
  const orders = nodes(optimized, 'Scan').find((scan) => scan.table === 'orders');
  assert.deepEqual(users.schema.map((column) => column.name), ['id']);
  assert.deepEqual(new Set(orders.schema.map((column) => column.name)), new Set(['user_id', 'total']));
});

test('TopN rewrite, redundant sort elimination, and zero-limit elimination are verified', () => {
  const rbo = new RuleBasedOptimizer();
  const topN = rbo.optimize(planQuery('SELECT id FROM users ORDER BY id DESC LIMIT 10 OFFSET 2', makeCatalog()));
  assert.ok(topN instanceof TopN);
  assert.equal(topN.limit.value, 10);
  assert.equal(topN.offset.value, 2);
  assert.equal(topN.orderBy[0].direction, 'DESC');
  assert.equal(nodes(topN, 'Sort').length, 0);
  assert.ok(rbo.trace.some((entry) => entry.rule === 'LimitPushdownToTopN'));

  const scan = new Scan('users', { columns: ['id'] });
  const redundant = rbo.optimize(new Sort(new Sort(scan, []), []));
  assert.ok(redundant instanceof Sort);
  assert.deepEqual(redundant.input, scan);
  const empty = rbo.optimize(new Limit(scan, 0));
  assert.ok(empty instanceof Values);
  assert.equal(empty.rows.length, 0);
});

test('cardinality estimator uses histograms, nulls, independence, containment, and operator semantics', () => {
  const catalog = makeCatalog();
  const estimator = new CardinalityEstimator(catalog);
  const users = planQuery('SELECT id FROM users', catalog).input;
  const equality = parseExpression('id = 5');
  approximately(estimator.estimatePredicate(equality, users), 0.01);
  approximately(estimatePredicateSelectivity(parseExpression('id = 5 AND active = TRUE'), users, catalog), 0.01 / 3);
  approximately(estimator.estimatePredicate(parseExpression('id = 5 OR id = 6'), users), 0.0199);
  approximately(estimator.estimatePredicate(parseExpression('id BETWEEN 10 AND 19'), users), 0.1, 0.005);
  approximately(estimator.estimatePredicate(parseExpression('region IS NULL'), users), 0.1);
  approximately(estimator.estimatePredicate(parseExpression('region IS NOT NULL'), users), 0.9);

  const join = planQuery('SELECT u.id FROM users u JOIN orders o ON o.user_id = u.id', catalog);
  const joinNode = one(join, 'Join');
  approximately(estimator.estimate(joinNode), 1000);
  const filtered = new Filter(users, equality);
  approximately(estimateCardinality(filtered, catalog), 1);
  assert.equal(estimator.estimate(new Limit(users, 10, 5)), 10);
  assert.equal(estimator.estimate(new Aggregate(users, [])), 1);
  assert.equal(estimator.estimate(new Union(users, users, true)), 200);
  assert.equal(estimator.estimate(new Union([users, users], false, 'INTERSECT')), 100);
});

test('CBO selects hash, index nested-loop, and sort-merge algorithms from cost and metadata', () => {
  const catalog = makeCatalog();
  const cbo = new CostBasedOptimizer(catalog);
  const users = cbo.physical(new Scan('users', {
    alias: 'u', rowCount: 100, columns: catalog.getTable('users').columns,
    schema: catalog.getTable('users').columns.map((column) => ({ ...column, qualifier: 'u', column })),
  }));
  const orders = cbo.physical(new Scan('orders', {
    alias: 'o', rowCount: 1000, columns: catalog.getTable('orders').columns,
    schema: catalog.getTable('orders').columns.map((column) => ({ ...column, qualifier: 'o', column })),
  }));
  const indexed = cbo.choosePhysicalJoin(users, orders, parseExpression('u.id = o.user_id'));
  assert.equal(indexed.physicalOperator, 'IndexNestedLoopJoin');
  assert.equal(indexed.joinAlgorithm, 'IndexNestedLoopJoin');
  assert.equal(indexed.index.name, 'orders_user_idx');
  assert.ok(Number.isFinite(indexed.cost));
  assert.ok(indexed.ioCost >= 0);
  assert.ok(indexed.cpuCost >= 0);
  assert.ok(cbo instanceof CBO);

  const noIndexes = new Catalog({
    a: { rowCount: 100, columns: { id: { distinctCount: 100 } } },
    b: { rowCount: 100, columns: { id: { distinctCount: 100 } } },
  });
  const plainCbo = new CostBasedOptimizer(noIndexes);
  const makeScan = (name) => {
    const table = noIndexes.getTable(name);
    return plainCbo.physical(new Scan(name, {
      columns: table.columns,
      schema: table.columns.map((column) => ({ ...column, qualifier: name, column })),
    }));
  };
  const a = makeScan('a');
  const b = makeScan('b');
  assert.equal(plainCbo.selectJoinAlgorithm(a, b, parseExpression('a.id = b.id')), 'HashJoin');
  assert.equal(plainCbo.selectJoinAlgorithm(a, b, parseExpression('a.id < b.id')), 'SortMergeJoin');
  assert.equal(plainCbo.selectJoinAlgorithm(a, b, null), 'NestedLoopJoin');
});

function orderingCatalog() {
  const makeTable = (name, rowCount) => ({
    name,
    rowCount,
    columns: {
      id: { type: 'INTEGER', values: Array.from({ length: rowCount }, (_, index) => index + 1), bucketCount: 8 },
      payload: { type: 'TEXT', distinctCount: Math.max(1, rowCount / 2) },
    },
  });
  return new Catalog([
    makeTable('large_a', 2000),
    makeTable('large_b', 1500),
    makeTable('tiny', 10),
  ]);
}

test('subset DP joins the small selective input first and costs less than syntactic order', () => {
  const catalog = orderingCatalog();
  const sql = `SELECT a.payload FROM large_a a
    JOIN large_b b ON b.id = a.id
    JOIN tiny t ON t.id = a.id
    WHERE t.id = 2`;
  const logical = planQuery(sql, catalog);
  const rbo = new RuleBasedOptimizer();
  const optimizedLogical = rbo.optimize(logical);

  const optimizedCbo = new CostBasedOptimizer(catalog);
  const optimized = optimizedCbo.optimize(optimizedLogical);
  const rootJoin = optimized.type === 'Join' ? optimized : optimized.input;
  const firstJoin = rootJoin.left.type === 'Join' ? rootJoin.left : rootJoin.right;
  const firstTables = nodes(firstJoin, 'Scan').map((scan) => scan.table);
  assert.deepEqual(new Set(firstTables), new Set(['large_a', 'tiny']));
  assert.equal(optimizedCbo.lastJoinOptimization.method, 'subset-dp');
  assert.equal(optimizedCbo.lastJoinOptimization.tableCount, 3);

  const naiveCbo = new CostBasedOptimizer(catalog, { optimizeJoinOrder: false });
  const naive = naiveCbo.optimize(optimizedLogical);
  assert.ok(optimized.cost < naive.cost, `${optimized.cost} should be lower than ${naive.cost}`);
  assert.ok(optimized.estimatedRows <= naive.estimatedRows + 1e-9);
});

test('physical explain output includes ASCII structure, estimates, costs, predicates, and hints', () => {
  const catalog = makeCatalog();
  const plan = optimizeQuery(`SELECT u.id, o.total FROM users u JOIN orders o ON u.id = o.user_id
    WHERE u.id = 5 ORDER BY o.total LIMIT 2`, catalog);
  const output = explainPlan(plan);
  assert.match(output, /^TopN \[rows=2\.00, selectivity=/);
  assert.match(output, /[├└]─ /);
  assert.match(output, /IndexNestedLoopJoin/);
  assert.match(output, /IndexScan/);
  assert.match(output, /TableScan/);
  assert.match(output, /u\.id = 5/);
  assert.match(output, /cost=\d+\.\d{2}/);
  assert.match(output, /physical=TopN/);
  assert.ok(output.split('\n').every((line) => line.includes('rows=') && line.includes('selectivity=') && line.includes('cost=')));
  assert.throws(() => explainPlan({}), /expects a plan node/);
});

test('eight-table subset DP stress test retains every relation and produces a finite plan', () => {
  const tables = Array.from({ length: 8 }, (_, index) => ({
    name: `t${index}`,
    rowCount: 20 + index * 5,
    columns: {
      id: { type: 'INTEGER', values: Array.from({ length: 20 + index * 5 }, (_, value) => value + 1) },
      value: { type: 'INTEGER', distinctCount: 10 },
    },
  }));
  const catalog = new Catalog(tables);
  const joins = tables.slice(1).map((_, index) => `JOIN t${index + 1} ON t${index + 1}.id = t${index}.id`).join(' ');
  const query = `SELECT t0.value FROM t0 ${joins} WHERE t7.id <= 5`;
  const optimizer = new QueryOptimizer(catalog);
  const plan = optimizer.optimize(query);
  const scans = nodes(plan, 'Scan');
  assert.equal(scans.length, 8);
  assert.deepEqual(new Set(scans.map((scan) => scan.table)), new Set(tables.map((table) => table.name)));
  assert.ok(Number.isFinite(plan.cost));
  assert.ok(plan.estimatedRows > 0);
  assert.equal(optimizer.cbo.lastJoinOptimization.method, 'subset-dp');
  assert.equal(optimizer.cbo.lastJoinOptimization.tableCount, 8);
  assert.ok(explainPlan(plan).split('\n').length >= 16);
});

test('window planning validates and retains partition, ordering, frame, and argument columns', () => {
  const catalog = new Catalog({
    metrics: {
      rowCount: 100,
      columns: {
        account: { type: 'INTEGER', distinctCount: 10 },
        ts: { type: 'INTEGER', distinctCount: 100 },
        value: { type: 'DOUBLE', distinctCount: 80 },
        unused: { type: 'TEXT' },
      },
    },
  });
  const planner = new LogicalPlanner(catalog);
  const logical = planner.plan(`SELECT sum(value) OVER (
    PARTITION BY account ORDER BY ts ROWS BETWEEN 1 PRECEDING AND CURRENT ROW
  ) AS running FROM metrics`);
  const optimized = new RuleBasedOptimizer().optimize(logical);
  const scan = one(optimized, 'Scan');
  assert.deepEqual(new Set(scan.schema.map((column) => column.name)), new Set(['account', 'ts', 'value']));
  assert.throws(() => planner.plan('SELECT sum(value) OVER (PARTITION BY missing) FROM metrics'), /Unknown column/);
});

test('scan index hints require a real index and negated predicates exclude NULL rows', () => {
  const catalog = makeCatalog();
  const cbo = new CostBasedOptimizer(catalog);
  const scan = planQuery('SELECT name FROM users', catalog).input;
  scan.predicate = parseExpression("name = 'Ada'");
  assert.equal(cbo.physical(scan).physicalOperator, 'TableScan');

  const estimator = new CardinalityEstimator(catalog);
  const users = planQuery('SELECT region FROM users', catalog).input;
  approximately(estimator.estimatePredicate(parseExpression("region NOT BETWEEN 'a' AND 'b'"), users), 0.9 * 0.75);
  approximately(estimator.estimatePredicate(parseExpression("region NOT IN ('a', 'b')"), users), 0.9 * 0.5);
});

test('catalog normalizes string columns, primary keys, and index column declarations', () => {
  const catalog = new Catalog({
    plain: { rowCount: 5, primaryKey: 'id', indexes: [{ columns: 'id' }], columns: ['id'] },
  });
  const table = catalog.getTable('plain');
  assert.equal(table.columns[0].type, 'UNKNOWN');
  assert.deepEqual(table.primaryKey, ['id']);
  assert.deepEqual(table.indexes[0].columns, ['id']);
  catalog.addIndex('plain', { columns: 'id' });
  assert.deepEqual(table.indexes[1].columns, ['id']);
});

test('greedy fallback handles more than eight tables and QueryOptimizer exposes all plan phases', () => {
  const tables = Array.from({ length: 9 }, (_, index) => ({
    name: `g${index}`,
    rowCount: 30 + index,
    columns: { id: { distinctCount: 30 + index }, value: { distinctCount: 5 } },
  }));
  const catalog = new Catalog(tables);
  const joins = tables.slice(1).map((_, index) => `JOIN g${index + 1} ON g${index + 1}.id = g${index}.id`).join(' ');
  const optimizer = new QueryOptimizer(catalog);
  const plan = optimizer.optimize(`SELECT g0.value FROM g0 ${joins}`);
  assert.equal(nodes(plan, 'Scan').length, 9);
  assert.equal(optimizer.cbo.lastJoinOptimization.method, 'greedy');
  assert.ok(Number.isFinite(plan.cost));
  assert.ok(optimizer.logicalPlan instanceof PlanNode);
  assert.ok(optimizer.optimizedLogicalPlan instanceof PlanNode);
  assert.equal(optimizer.physicalPlan, plan);
  assert.ok(Array.isArray(optimizer.ruleTrace()));
  assert.equal(optimizePlan(optimizer.logicalPlan, catalog).type, plan.type);
});
