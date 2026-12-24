// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { joinLayout } from '../relations.mjs';
import { nameKey } from '../shared.mjs';
import { singleValueKey } from '../values.mjs';
import { asOperator, VectorOperator } from './base.mjs';

export class HashJoinOperator extends VectorOperator {
  /** @param {any} left @param {any} right @param {{ joinType?: string, condition?: Function|null, leftKey?: Function, rightKey?: Function }} [options={}] */
  constructor(left, right, options = {}) {
    super();
    this.left = asOperator(left);
    this.right = asOperator(right);
    this.joinType = nameKey(options.joinType ?? 'inner');
    if (!['inner', 'left', 'right', 'full', 'cross'].includes(this.joinType)) throw new RangeError(`Unsupported join type: ${this.joinType}`);
    this.condition = options.condition ?? (() => true);
    this.leftKey = options.leftKey ?? (() => '');
    this.rightKey = options.rightKey ?? (() => '');
    this.output = null;
  }

  async collect() {
    const left = await this.left.collect();
    const right = await this.right.collect();
    const { columns, combine } = joinLayout(left, right);
    this.schema = columns;
    const hash = new Map();
    for (let index = 0; index < right.rows.length; index += 1) {
      const key = singleValueKey(this.rightKey(right.rows[index], right.columns));
      let bucket = hash.get(key);
      if (bucket === undefined) {
        bucket = [];
        hash.set(key, bucket);
      }
      bucket.push(index);
    }
    const emitUnmatchedLeft = this.joinType === 'left' || this.joinType === 'full';
    const emitUnmatchedRight = this.joinType === 'right' || this.joinType === 'full';
    const matchedRight = emitUnmatchedRight ? new Set() : null;
    const rows = [];
    for (const leftRow of left.rows) {
      let matched = false;
      const candidates = hash.get(singleValueKey(this.leftKey(leftRow, left.columns)));
      if (candidates !== undefined) {
        for (const rightIndex of candidates) {
          const rightRow = right.rows[rightIndex];
          const row = combine(leftRow, rightRow);
          if (this.joinType === 'cross' || await this.condition(row, columns, leftRow, rightRow) === true) {
            matched = true;
            if (matchedRight !== null) matchedRight.add(rightIndex);
            rows.push(row);
          }
        }
      }
      if (!matched && emitUnmatchedLeft) rows.push(combine(leftRow, null));
    }
    if (emitUnmatchedRight) {
      for (let index = 0; index < right.rows.length; index += 1) {
        if (!matchedRight.has(index)) rows.push(combine(null, right.rows[index]));
      }
    }
    return { columns, rows };
  }
}
