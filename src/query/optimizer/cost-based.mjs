// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { CardinalityEstimator, collectScans, isColumnReference } from './cardinality.mjs';
import { Catalog } from './catalog.mjs';
import { collectColumnRefs, combinePredicates, matchingColumns, splitConjuncts } from './expressions.mjs';
import { foldExpression } from './folding.mjs';
import { Join, clonePlan, planChildren, withChildren } from './plan-nodes.mjs';
import { COMPARISONS, DEFAULT_SCAN_ROWS, clamp, isLiteral, nameKey, unqualifiedReferenceName } from './shared.mjs';

/** @param {PlanNode} plan @param {Expression} predicate @returns {Expression|null} */
function firstIndexablePredicate(plan, predicate) {
  return splitConjuncts(predicate).find((conjunct) =>
    conjunct.type === 'BinaryExpression' && COMPARISONS.has(conjunct.operator)
    && ((isColumnReference(conjunct.left) && isLiteral(conjunct.right))
      || (isColumnReference(conjunct.right) && isLiteral(conjunct.left)))) ?? null;
}

/** Cost-based physical optimizer and join enumerator. */
export class CostBasedOptimizer {
  /** @param {Catalog|null|{ catalog?: Catalog|null, optimizeJoinOrder?: boolean, ioWeight?: number, cpuWeight?: number }} [catalog=null] @param {object} [options={}] */
  constructor(catalog = null, options = {}) {
    this.catalog = catalog instanceof Catalog || catalog === null ? catalog : catalog.catalog ?? null;
    this.options = catalog instanceof Catalog || catalog === null ? options : catalog;
    this.ioWeight = this.options.ioWeight ?? 1;
    this.cpuWeight = this.options.cpuWeight ?? 1;
    this.optimizeJoinOrderEnabled = this.options.optimizeJoinOrder ?? true;
    this.estimator = new CardinalityEstimator(this.catalog);
    this.trace = [];
    this.optimizationTrace = this.trace;
    this.lastJoinOptimization = null;
  }

  /** @param {PlanNode} plan @returns {PlanNode} */
  optimize(plan) {
    this.trace = [];
    this.optimizationTrace = this.trace;
    return this.physical(plan);
  }

  /** @param {PlanNode} plan @returns {PlanNode} */
  physical(plan) {
    if (plan.type === 'Join' && ['inner', 'cross'].includes(plan.joinType) && this.optimizeJoinOrderEnabled) {
      return this.optimizeJoinOrder(plan);
    }
    if (plan.type === 'Join') {
      const left = this.physical(plan.left);
      const right = this.physical(plan.right);
      return this.choosePhysicalJoin(left, right, plan.condition, plan.joinType);
    }
    if (plan.type === 'Scan') return this.physicalScan(plan);
    if (plan.type === 'Filter') {
      const input = this.physical(plan.input);
      return this.physicalFilter(plan, input);
    }

    const result = withChildren(plan, planChildren(plan).map((child) => this.physical(child)));
    const rows = this.estimator.estimate(result);
    const inputRows = result.input ? this.estimator.estimate(result.input) : null;
    const selectivity = inputRows > 0 ? clamp(rows / inputRows) : 1;
    switch (plan.type) {
      case 'Project':
        result.physicalOperator = result.distinct ? 'HashDistinct' : 'Project';
        return this.setCost(result, rows, selectivity, 0, rows * (result.distinct ? 0.08 : 0.01));
      case 'Aggregate':
        result.physicalOperator = 'HashAggregate';
        return this.setCost(result, rows, selectivity, 0, this.estimator.estimate(result.input) * 0.12 + rows * 0.03);
      case 'Sort': {
        const input = this.estimator.estimate(result.input);
        result.physicalOperator = 'Sort';
        return this.setCost(result, rows, 1, 0, input * Math.log2(Math.max(2, input)) * 0.2);
      }
      case 'TopN':
        result.physicalOperator = 'TopN';
        return this.setCost(result, rows, selectivity, 0, this.estimator.estimate(result.input) * Math.log2(Math.max(2, rows)) * 0.05);
      case 'Limit':
        result.physicalOperator = 'Limit';
        return this.setCost(result, rows, selectivity, 0, rows * 0.005);
      case 'Union':
        result.physicalOperator = `${result.operator}${result.all ? 'All' : ''}SetOp`;
        return this.setCost(result, rows, 1, 0, rows * (result.all ? 0.01 : 0.1));
      case 'Window':
        result.physicalOperator = 'Window';
        return this.setCost(result, rows, 1, 0, rows * Math.log2(Math.max(2, rows)) * 0.08);
      case 'CteRef':
        result.physicalOperator = 'CteScan';
        if (result.definition) result.definition = this.physical(result.definition);
        return this.setCost(result, rows, 1, rows * 0.01, rows * 0.005);
      case 'Values':
        result.physicalOperator = 'Values';
        return this.setCost(result, rows, 1, 0, rows * 0.005);
      default:
        throw new TypeError(`Cannot create a physical plan for ${plan.type}`);
    }
  }

  /** @param {Scan} plan @returns {Scan} */
  physicalScan(plan) {
    const result = clonePlan(plan);
    const baseRows = plan.rowCount ?? this.catalog?.getTable(plan.table)?.rowCount ?? DEFAULT_SCAN_ROWS;
    const rows = this.estimator.estimate(result);
    const candidate = plan.predicate && firstIndexablePredicate(result, plan.predicate);
    const reference = candidate && (isColumnReference(candidate.left) ? candidate.left : candidate.right);
    const indexed = candidate && this.findIndex(result, reference);
    result.physicalOperator = indexed ? 'IndexScan' : 'TableScan';
    result.estimatedRows = rows;
    result.selectivity = baseRows > 0 ? clamp(rows / baseRows) : 1;
    if (indexed) {
      result.ioCost = Math.log2(Math.max(2, baseRows)) + rows * 0.12;
      result.cpuCost = rows * 0.01;
    } else {
      result.ioCost = baseRows * 0.1;
      result.cpuCost = baseRows * 0.01;
    }
    result.cost = this.ioWeight * result.ioCost + this.cpuWeight * result.cpuCost;
    return result;
  }

  /** @param {Filter} plan @param {PlanNode} input @returns {Filter} */
  physicalFilter(plan, input) {
    const result = clonePlan(plan);
    result.input = input;
    result.predicate = foldExpression(result.predicate);
    result.physicalOperator = 'Filter';
    const inputRows = input.estimatedRows ?? this.estimator.estimate(input);
    result.selectivity = this.estimator.estimatePredicate(result.predicate, input);
    result.estimatedRows = inputRows * result.selectivity;
    if (input.type === 'Scan') {
      const candidate = firstIndexablePredicate(input, result.predicate);
      const reference = candidate && (isColumnReference(candidate.left) ? candidate.left : candidate.right);
      if (candidate && this.findIndex(input, reference)) {
        input.physicalOperator = 'IndexScan';
        input.ioCost = Math.log2(Math.max(2, inputRows)) + result.estimatedRows * 0.12;
        input.cpuCost = result.estimatedRows * 0.01;
        input.cost = this.ioWeight * input.ioCost + this.cpuWeight * input.cpuCost;
      }
    }
    result.ioCost = input.ioCost ?? 0;
    result.cpuCost = (input.cpuCost ?? 0) + inputRows * 0.02;
    result.cost = this.ioWeight * result.ioCost + this.cpuWeight * result.cpuCost;
    return result;
  }

  /** @param {PlanNode} node @param {number} rows @param {number} selectivity @param {number} io @param {number} cpu @returns {PlanNode} */
  setCost(node, rows, selectivity, io, cpu) {
    const children = planChildren(node);
    node.estimatedRows = rows;
    node.selectivity = selectivity;
    node.ioCost = io + children.reduce((sum, child) => sum + (child.ioCost ?? 0), 0);
    node.cpuCost = cpu + children.reduce((sum, child) => sum + (child.cpuCost ?? 0), 0);
    node.cost = this.ioWeight * node.ioCost + this.cpuWeight * node.cpuCost;
    return node;
  }

  /** @param {PlanNode} input @param {Expression} reference @returns {object|null} */
  findIndex(input, reference) {
    if (!this.catalog || !isColumnReference(reference)) return null;
    for (const scan of collectScans(input)) {
      if (matchingColumns(scan, reference).length !== 1) continue;
      const table = this.catalog.getTable(scan.table);
      const column = table?.columnMap.get(unqualifiedReferenceName(reference));
      if (!table || !column) continue;
      const index = table.indexes.find((candidate) => nameKey(candidate.columns[0]) === nameKey(column.name));
      if (index) return { table, scan, column, index };
      if (table.primaryKey.some((key) => nameKey(key) === nameKey(column.name))) {
        return { table, scan, column, index: { name: `${table.name}_pkey`, columns: [column.name], unique: true } };
      }
    }
    return null;
  }

  /** @param {PlanNode} left @param {PlanNode} right @param {Expression|null} condition @returns {object[]} */
  equiPairs(left, right, condition) {
    const pairs = [];
    for (const predicate of splitConjuncts(condition)) {
      if (predicate.type !== 'BinaryExpression' || predicate.operator !== '='
        || !isColumnReference(predicate.left) || !isColumnReference(predicate.right)) continue;
      if (matchingColumns(left, predicate.left).length === 1 && matchingColumns(right, predicate.right).length === 1) {
        pairs.push({ left: predicate.left, right: predicate.right });
      } else if (matchingColumns(right, predicate.left).length === 1 && matchingColumns(left, predicate.right).length === 1) {
        pairs.push({ left: predicate.right, right: predicate.left });
      }
    }
    return pairs;
  }

  /**
   * @param {PlanNode} left
   * @param {PlanNode} right
   * @param {Expression|null} condition
   * @param {string} [joinType='inner']
   * @returns {Join}
   */
  choosePhysicalJoin(left, right, condition, joinType = 'inner') {
    const result = new Join(left, right, joinType, condition);
    const leftRows = left.estimatedRows ?? this.estimator.estimate(left);
    const rightRows = right.estimatedRows ?? this.estimator.estimate(right);
    const rows = this.estimator.estimate(result);
    const selectivity = leftRows * rightRows > 0 ? clamp(rows / (leftRows * rightRows)) : 0;
    const pairs = this.equiPairs(left, right, condition);
    const candidates = [];

    if (!condition) {
      result.physicalOperator = 'NestedLoopJoin';
      result.joinAlgorithm = 'NestedLoopJoin';
      return this.setCost(result, rows, 1, 0, leftRows * Math.max(1, rightRows) * 0.02);
    }

    if (pairs.length > 0) {
      const hash = clonePlan(result);
      hash.physicalOperator = 'HashJoin';
      hash.joinAlgorithm = 'HashJoin';
      this.setCost(hash, rows, selectivity, 0, leftRows + rightRows + rows * 0.02);
      candidates.push(hash);
    }

    const sort = clonePlan(result);
    sort.physicalOperator = 'SortMergeJoin';
    sort.joinAlgorithm = 'SortMergeJoin';
    const sortCpu = leftRows * Math.log2(Math.max(2, leftRows)) * 0.15
      + rightRows * Math.log2(Math.max(2, rightRows)) * 0.15
      + leftRows + rightRows + rows * 0.01;
    this.setCost(sort, rows, selectivity, (leftRows + rightRows) * 0.01, sortCpu);
    candidates.push(sort);

    if (joinType !== 'full') {
      for (const pair of pairs) {
        const directions = [
          { outer: left, inner: right, outerRef: pair.left, innerRef: pair.right, swap: false },
          { outer: right, inner: left, outerRef: pair.right, innerRef: pair.left, swap: true },
        ];
        for (const direction of directions) {
          if (joinType === 'left' && direction.swap) continue;
          if (joinType === 'right' && !direction.swap) continue;
          const index = this.findIndex(direction.inner, direction.innerRef);
          if (!index) continue;
          const outerRows = direction.swap ? rightRows : leftRows;
          const innerRows = direction.swap ? leftRows : rightRows;
          const matches = Math.max(1 / Math.max(1, outerRows), rows / Math.max(1, outerRows));
          const indexed = new Join(
            direction.swap ? right : left,
            direction.swap ? left : right,
            joinType,
            condition,
          );
          indexed.physicalOperator = 'IndexNestedLoopJoin';
          indexed.joinAlgorithm = 'IndexNestedLoopJoin';
          indexed.index = { table: index.table.name, column: index.column.name, name: index.index.name };
          indexed.estimatedRows = rows;
          indexed.selectivity = selectivity;
          indexed.ioCost = (direction.outer.ioCost ?? 0) + (direction.inner.ioCost ?? 0) * 0.01
            + outerRows * 0.05 + matches * outerRows * 0.08;
          indexed.cpuCost = (direction.outer.cpuCost ?? 0) + (direction.inner.cpuCost ?? 0) * 0.01
            + outerRows * 0.2 + rows * 0.02 + innerRows * 0.0001;
          indexed.cost = this.ioWeight * indexed.ioCost + this.cpuWeight * indexed.cpuCost;
          candidates.push(indexed);
        }
      }
    }

    candidates.sort((a, b) => a.cost - b.cost || a.physicalOperator.localeCompare(b.physicalOperator));
    return candidates[0];
  }

  /** @param {PlanNode} left @param {PlanNode} right @param {Expression|null} condition @returns {string} */
  selectJoinAlgorithm(left, right, condition) {
    return this.choosePhysicalJoin(left, right, condition).physicalOperator;
  }

  /** @param {PlanNode} plan @returns {{ leaves: PlanNode[], conditions: Expression[] }} */
  flattenJoins(plan) {
    if (plan.type === 'Join' && ['inner', 'cross'].includes(plan.joinType)) {
      const left = this.flattenJoins(plan.left);
      const right = this.flattenJoins(plan.right);
      return {
        leaves: [...left.leaves, ...right.leaves],
        conditions: [...left.conditions, ...right.conditions, ...splitConjuncts(plan.condition)],
      };
    }
    return { leaves: [plan], conditions: [] };
  }

  /** @param {PlanNode} original @returns {PlanNode} */
  optimizeJoinOrder(original) {
    const { leaves, conditions } = this.flattenJoins(original);
    if (leaves.length < 2) return this.physical(leaves[0]);
    const physicalLeaves = leaves.map((leaf) => this.physical(leaf));
    const result = physicalLeaves.length <= 8
      ? this.subsetDP(physicalLeaves, conditions)
      : this.greedyJoinOrder(physicalLeaves, conditions);
    this.lastJoinOptimization = {
      method: physicalLeaves.length <= 8 ? 'subset-dp' : 'greedy',
      tableCount: physicalLeaves.length,
      cost: result.cost,
      estimatedRows: result.estimatedRows,
    };
    this.trace.push({ ...this.lastJoinOptimization });
    return result;
  }

  /**
   * @param {number|Set<number>} mask
   * @param {number|Set<number>} leftMask
   * @param {number|Set<number>} rightMask
   * @param {PlanNode[]} leaves
   * @param {Expression[]} conditions
   * @returns {Expression[]}
   */
  applicableConditions(mask, leftMask, rightMask, leaves, conditions) {
    const includes = (selection, index) => selection instanceof Set
      ? selection.has(index)
      : (selection & (1 << index)) !== 0;
    const selected = leaves.filter((_, index) => includes(mask, index));
    const schema = selected.flatMap((leaf) => leaf.schema);
    const scope = { schema };
    const left = { schema: leaves.filter((_, index) => includes(leftMask, index)).flatMap((leaf) => leaf.schema) };
    const right = { schema: leaves.filter((_, index) => includes(rightMask, index)).flatMap((leaf) => leaf.schema) };
    return conditions.filter((condition) => {
      const references = collectColumnRefs(condition);
      if (references.length === 0) {
        return mask instanceof Set ? mask.size === leaves.length : mask === (1 << leaves.length) - 1;
      }
      if (!references.every((reference) => matchingColumns(scope, reference).length >= 1)) return false;
      const inLeft = references.some((reference) => matchingColumns(left, reference).length >= 1);
      const inRight = references.some((reference) => matchingColumns(right, reference).length >= 1);
      return inLeft && inRight;
    });
  }

  /** @param {PlanNode[]} leaves @param {Expression[]} conditions @returns {PlanNode} */
  subsetDP(leaves, conditions) {
    const size = 1 << leaves.length;
    const states = new Array(size);
    for (let index = 0; index < leaves.length; index += 1) states[1 << index] = leaves[index];
    for (let mask = 1; mask < size; mask += 1) {
      if ((mask & (mask - 1)) === 0) continue;
      const leastBit = mask & -mask;
      let best = null;
      for (let leftMask = (mask - 1) & mask; leftMask > 0; leftMask = (leftMask - 1) & mask) {
        if ((leftMask & leastBit) === 0) continue;
        const rightMask = mask ^ leftMask;
        if (!states[leftMask] || !states[rightMask]) continue;
        const predicates = this.applicableConditions(mask, leftMask, rightMask, leaves, conditions);
        const candidate = this.choosePhysicalJoin(
          states[leftMask],
          states[rightMask],
          combinePredicates(predicates),
          predicates.length > 0 ? 'inner' : 'cross',
        );
        if (!best || candidate.cost < best.cost) best = candidate;
      }
      states[mask] = best;
    }
    return states[size - 1];
  }

  /** @param {PlanNode[]} leaves @param {Expression[]} conditions @returns {PlanNode} */
  greedyJoinOrder(leaves, conditions) {
    let states = leaves.map((leaf, index) => ({ plan: leaf, members: new Set([index]) }));
    while (states.length > 1) {
      let best = null;
      for (let left = 0; left < states.length; left += 1) {
        for (let right = left + 1; right < states.length; right += 1) {
          const members = new Set([...states[left].members, ...states[right].members]);
          const predicates = this.applicableConditions(members, states[left].members, states[right].members, leaves, conditions);
          const candidate = this.choosePhysicalJoin(
            states[left].plan,
            states[right].plan,
            combinePredicates(predicates),
            predicates.length > 0 ? 'inner' : 'cross',
          );
          if (!best || candidate.cost < best.plan.cost) best = { plan: candidate, members };
        }
      }
      states = states.filter((state) => ![...state.members].every((index) => best.members.has(index)));
      states.push(best);
    }
    return states[0].plan;
  }
}

export { CostBasedOptimizer as CBO };
