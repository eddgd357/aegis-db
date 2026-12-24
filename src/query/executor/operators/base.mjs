// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { ColumnBatch } from '../column-batch.mjs';
import { BATCH_SIZE, batchSizeOption } from '../shared.mjs';

export class VectorOperator {
  constructor() {
    this.schema = [];
    this.opened = false;
  }

  async open() { this.opened = true; }
  async next() { return null; }
  async close() { this.opened = false; }

  /** @returns {Promise<import('../shared.mjs').Relation>} */
  async collect() {
    await this.open();
    const rows = [];
    try {
      while (true) {
        const batch = await this.next();
        if (batch === null) break;
        for (const row of batch.toRows()) rows.push(row);
      }
    } finally {
      await this.close();
    }
    return { columns: this.schema, rows };
  }
}

export class RelationOperator extends VectorOperator {
  /** @param {import('../shared.mjs').Relation} relation @param {{ batchSize?: number }} [options={}] */
  constructor(relation, options = {}) {
    super();
    this.relation = relation;
    this.schema = relation.columns;
    this.batchSize = batchSizeOption(options.batchSize ?? BATCH_SIZE);
    this.offset = 0;
  }

  async open() {
    this.offset = 0;
    this.opened = true;
  }

  async next() {
    if (this.offset >= this.relation.rows.length) return null;
    const rows = this.relation.rows.slice(this.offset, this.offset + this.batchSize);
    this.offset += rows.length;
    return ColumnBatch.fromRows(rows, this.schema.map((column) => column.key));
  }
}

/** @param {any} input @returns {VectorOperator} */
export function asOperator(input) {
  return input instanceof VectorOperator ? input : new RelationOperator(input);
}
