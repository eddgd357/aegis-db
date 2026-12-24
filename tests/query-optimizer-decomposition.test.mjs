import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';

import * as optimizer from '../src/query/optimizer.mjs';
import { Catalog } from '../src/query/optimizer/catalog.mjs';
import { CostBasedOptimizer } from '../src/query/optimizer/cost-based.mjs';
import { foldExpression } from '../src/query/optimizer/folding.mjs';
import { LogicalPlanner } from '../src/query/optimizer/logical-planner.mjs';
import { PlanNode } from '../src/query/optimizer/plan-nodes.mjs';
import { RuleBasedOptimizer } from '../src/query/optimizer/rule-based.mjs';
import { EquiDepthHistogram } from '../src/query/optimizer/statistics.mjs';

const expectedExports = [
  'Aggregate',
  'CBO',
  'CardinalityEstimator',
  'Catalog',
  'CatalogError',
  'CostBasedOptimizer',
  'CteRef',
  'EquiDepthHistogram',
  'Filter',
  'Join',
  'Limit',
  'LogicalPlanner',
  'PlanNode',
  'Project',
  'QueryOptimizer',
  'QueryPlannerError',
  'RBO',
  'RuleBasedOptimizer',
  'Scan',
  'SchemaRegistry',
  'Sort',
  'TopN',
  'Union',
  'Values',
  'Window',
  'collectColumnRefs',
  'combinePredicates',
  'default',
  'estimateCardinality',
  'estimatePredicateSelectivity',
  'explainPlan',
  'foldExpression',
  'optimizePlan',
  'optimizeQuery',
  'planChildren',
  'planQuery',
  'splitConjuncts',
];

test('optimizer facade retains the exact named and default export surface', () => {
  assert.deepEqual(Object.keys(optimizer).sort(), expectedExports);
  assert.equal(optimizer.default, optimizer.QueryOptimizer);
  assert.equal(optimizer.SchemaRegistry, optimizer.Catalog);
  assert.equal(optimizer.RBO, optimizer.RuleBasedOptimizer);
  assert.equal(optimizer.CBO, optimizer.CostBasedOptimizer);
});

test('facade and implementation modules share class and function identities', () => {
  assert.equal(optimizer.Catalog, Catalog);
  assert.equal(optimizer.EquiDepthHistogram, EquiDepthHistogram);
  assert.equal(optimizer.PlanNode, PlanNode);
  assert.equal(optimizer.LogicalPlanner, LogicalPlanner);
  assert.equal(optimizer.RuleBasedOptimizer, RuleBasedOptimizer);
  assert.equal(optimizer.CostBasedOptimizer, CostBasedOptimizer);
  assert.equal(optimizer.foldExpression, foldExpression);
});

test('decomposed planning stages match the integrated optimizer end to end', () => {
  const catalog = new Catalog({
    users: {
      rowCount: 100,
      primaryKey: ['id'],
      columns: {
        id: { type: 'INTEGER', values: Array.from({ length: 100 }, (_, index) => index + 1) },
        active: { type: 'BOOLEAN', distinctCount: 2 },
      },
    },
    orders: {
      rowCount: 500,
      indexes: [{ name: 'orders_user_idx', columns: ['user_id'] }],
      columns: {
        user_id: { type: 'INTEGER', distinctCount: 100 },
        total: { type: 'DOUBLE', distinctCount: 500 },
      },
    },
  });
  const sql = `SELECT u.id, o.total FROM users u
    JOIN orders o ON o.user_id = u.id
    WHERE u.id = 7 AND u.active = TRUE
    ORDER BY o.total DESC LIMIT 3`;

  const logical = new LogicalPlanner(catalog).plan(sql);
  const rewritten = new RuleBasedOptimizer().optimize(logical);
  const staged = new CostBasedOptimizer(catalog).optimize(rewritten);
  const integrated = optimizer.optimizeQuery(sql, catalog);

  assert.equal(optimizer.explainPlan(integrated), optimizer.explainPlan(staged));
  assert.equal(integrated.type, 'TopN');
  assert.ok(Number.isFinite(integrated.estimatedRows));
  assert.ok(integrated.estimatedRows > 0 && integrated.estimatedRows <= 3);
  assert.ok(optimizer.explainPlan(integrated).includes('IndexNestedLoopJoin'));
  assert.ok(optimizer.planQuery(sql, catalog) instanceof PlanNode);
});

test('optimizer implementation stays modular, relative-only, and behind a clean facade', async () => {
  const directory = new URL('../src/query/optimizer/', import.meta.url);
  const names = (await readdir(directory)).filter((name) => name.endsWith('.mjs')).sort();
  assert.deepEqual(names, [
    'cardinality.mjs',
    'catalog.mjs',
    'cost-based.mjs',
    'expressions.mjs',
    'folding.mjs',
    'logical-planner.mjs',
    'plan-nodes.mjs',
    'query-optimizer.mjs',
    'rule-based.mjs',
    'shared.mjs',
    'statistics.mjs',
  ]);

  for (const name of names) {
    const source = await readFile(new URL(name, directory), 'utf8');
    assert.doesNotMatch(source, /from\s+['"][^'"]*optimizer\.mjs['"]/u, `${name} must not import the facade`);
    for (const match of source.matchAll(/(?:from\s+|import\s*)['"]([^'"]+)['"]/g)) {
      assert.ok(match[1].startsWith('node:') || match[1].startsWith('./') || match[1].startsWith('../'), `${name}: external dependency ${match[1]}`);
    }
  }

  const facade = await readFile(new URL('../src/query/optimizer.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(facade, /^\s*import\s/mu);
  assert.doesNotMatch(facade, /\b(?:class|function)\s+[A-Za-z_$]/u);
  assert.ok(facade.split('\n').length <= 40);
});
