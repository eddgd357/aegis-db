// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
export { EquiDepthHistogram } from './optimizer/statistics.mjs';
export { Catalog, CatalogError, SchemaRegistry } from './optimizer/catalog.mjs';
export {
  Aggregate,
  CteRef,
  Filter,
  Join,
  Limit,
  PlanNode,
  Project,
  Scan,
  Sort,
  TopN,
  Union,
  Values,
  Window,
  planChildren,
} from './optimizer/plan-nodes.mjs';
export { collectColumnRefs, combinePredicates, splitConjuncts } from './optimizer/expressions.mjs';
export { LogicalPlanner, QueryPlannerError, planQuery } from './optimizer/logical-planner.mjs';
export { foldExpression } from './optimizer/folding.mjs';
export { RBO, RuleBasedOptimizer } from './optimizer/rule-based.mjs';
export {
  CardinalityEstimator,
  estimateCardinality,
  estimatePredicateSelectivity,
} from './optimizer/cardinality.mjs';
export { CBO, CostBasedOptimizer } from './optimizer/cost-based.mjs';
export { QueryOptimizer, explainPlan, optimizePlan, optimizeQuery } from './optimizer/query-optimizer.mjs';

export { QueryOptimizer as default } from './optimizer/query-optimizer.mjs';
