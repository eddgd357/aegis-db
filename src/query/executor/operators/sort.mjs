// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { isNull, nameKey } from '../shared.mjs';
import { compareValues } from '../values.mjs';
import { asOperator, VectorOperator } from './base.mjs';

/** @typedef {{ row: Record<string, any>, keys: any[], index: number }} OrderedRow */

/** @param {Array<{ direction?: string|null, nulls?: string|null }>} orderBy */
export function orderingTerms(orderBy) {
  return orderBy.map((term) => {
    const descending = nameKey(term.direction) === 'desc';
    return {
      nullsFirst: (term.nulls ?? (descending ? 'FIRST' : 'LAST')) === 'FIRST',
      direction: descending ? -1 : 1,
    };
  });
}

/** @param {OrderedRow} left @param {OrderedRow} right @param {ReturnType<typeof orderingTerms>} terms */
export function compareOrderedRows(left, right, terms) {
  for (let index = 0; index < terms.length; index += 1) {
    const a = left.keys[index];
    const b = right.keys[index];
    const aNull = isNull(a);
    const bNull = isNull(b);
    if (aNull || bNull) {
      if (aNull && bNull) continue;
      const result = aNull ? -1 : 1;
      return terms[index].nullsFirst ? result : -result;
    }
    const result = compareValues(a, b);
    if (result !== 0) return result * terms[index].direction;
  }
  return left.index - right.index;
}

/** @param {import('../shared.mjs').Relation} input @param {Array<{ expression: Function }>} orderBy @returns {Promise<import('../shared.mjs').Relation>} */
export async function sortRelation(input, orderBy) {
  const terms = orderingTerms(orderBy);
  const evaluated = new Array(input.rows.length);
  for (let index = 0; index < input.rows.length; index += 1) {
    const keys = [];
    for (const term of orderBy) keys.push(await term.expression(input.rows[index], input.columns));
    evaluated[index] = { row: input.rows[index], keys, index };
  }
  evaluated.sort((left, right) => compareOrderedRows(left, right, terms));
  return { columns: input.columns, rows: evaluated.map((entry) => entry.row) };
}

/** @param {OrderedRow[]} heap @param {OrderedRow} value @param {(left: OrderedRow, right: OrderedRow) => number} compare */
function pushWorstFirst(heap, value, compare) {
  let index = heap.length;
  heap.push(value);
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if (compare(heap[parent], value) >= 0) break;
    heap[index] = heap[parent];
    index = parent;
  }
  heap[index] = value;
}

/** @param {OrderedRow[]} heap @param {OrderedRow} value @param {(left: OrderedRow, right: OrderedRow) => number} compare */
function replaceWorst(heap, value, compare) {
  let index = 0;
  while (true) {
    const left = index * 2 + 1;
    if (left >= heap.length) break;
    const right = left + 1;
    const child = right < heap.length && compare(heap[right], heap[left]) > 0 ? right : left;
    if (compare(heap[child], value) <= 0) break;
    heap[index] = heap[child];
    index = child;
  }
  heap[index] = value;
}

export class SortOperator extends VectorOperator {
  /** @param {any} input @param {Array<{ compare?: Function, direction?: string|null, nulls?: string|null, expression?: Function }>} orderBy */
  constructor(input, orderBy) {
    super();
    this.input = asOperator(input);
    this.orderBy = orderBy;
    this.schema = this.input.schema;
  }

  async collect() {
    return sortRelation(await this.input.collect(), this.orderBy);
  }
}

export class TopNOperator extends SortOperator {
  /** @param {any} input @param {any[]} orderBy @param {number} limit @param {number} [offset=0] */
  constructor(input, orderBy, limit, offset = 0) {
    super(input, orderBy);
    this.limit = limit;
    this.offset = offset;
  }

  async collect() {
    const bounded = Number.isSafeInteger(this.limit) && this.limit > 0
      && Number.isSafeInteger(this.offset) && this.offset >= 0
      && Number.isSafeInteger(this.offset + this.limit);
    if (!bounded) {
      const sorted = await super.collect();
      return { columns: sorted.columns, rows: sorted.rows.slice(this.offset, this.offset + this.limit) };
    }

    const input = await this.input.collect();
    const retained = this.offset + this.limit;
    if (retained >= input.rows.length) {
      const sorted = await sortRelation(input, this.orderBy);
      return { columns: sorted.columns, rows: sorted.rows.slice(this.offset, retained) };
    }

    const terms = orderingTerms(this.orderBy);
    const compare = (left, right) => compareOrderedRows(left, right, terms);
    /** @type {OrderedRow[]} */
    const heap = [];
    for (let index = 0; index < input.rows.length; index += 1) {
      const keys = [];
      for (const term of this.orderBy) keys.push(await term.expression(input.rows[index], input.columns));
      const entry = { row: input.rows[index], keys, index };
      if (heap.length < retained) pushWorstFirst(heap, entry, compare);
      else if (compare(entry, heap[0]) < 0) replaceWorst(heap, entry, compare);
    }
    heap.sort(compare);
    return {
      columns: input.columns,
      rows: heap.slice(this.offset, retained).map((entry) => entry.row),
    };
  }
}
