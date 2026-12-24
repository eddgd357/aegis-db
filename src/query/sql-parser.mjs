// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
const KEYWORDS = new Set([
  'ALL', 'ANALYZE', 'AND', 'AS', 'ASC', 'BETWEEN', 'BOTH', 'BY', 'CASE',
  'CAST', 'CREATE', 'CROSS', 'CURRENT', 'DEFAULT', 'DELETE', 'DESC', 'DISTINCT', 'DROP',
  'ELSE', 'END', 'ESCAPE', 'EXCEPT', 'EXCLUDE', 'EXISTS', 'EXPLAIN', 'FALSE',
  'FIRST', 'FOLLOWING', 'FROM', 'FULL', 'GROUP', 'GROUPS', 'HAVING', 'IF', 'IN',
  'INNER', 'INSERT', 'INTERSECT', 'INTO', 'IS', 'JOIN', 'KEY', 'LAST',
  'LEFT', 'LIKE', 'LIMIT', 'NO', 'NOT', 'NULL', 'NULLS', 'OFFSET', 'ON',
  'OR', 'ORDER', 'OTHERS', 'OUTER', 'OVER', 'PARTITION', 'PRECEDING',
  'PRIMARY', 'RANGE', 'RECURSIVE', 'RIGHT', 'ROW', 'ROWS', 'SELECT', 'SET',
  'TABLE', 'THEN', 'TIES', 'TRUE', 'UNBOUNDED', 'UNION', 'UPDATE', 'USING',
  'VALUES', 'WHEN', 'WHERE', 'WINDOW', 'WITH', 'WITHOUT',
]);

const COMPARISON_OPERATORS = new Set(['=', '!=', '<>', '<', '<=', '>', '>=']);
const FRAME_UNITS = new Set(['ROWS', 'RANGE', 'GROUPS']);
const MAX_NESTING_DEPTH = 200;

/**
 * @typedef {{ line: number, col: number, offset: number }} SqlPosition
 * @typedef {{ type: string, value: unknown, raw: string, line: number, col: number,
 *   offset: number, start: SqlPosition, end: SqlPosition, quoted?: boolean,
 *   quote?: string }} SqlToken
 * @typedef {{ type: 'Identifier', name: string, quoted: boolean, quote: string|null }} Identifier
 * @typedef {{ type: 'QualifiedName', parts: Identifier[] }} QualifiedName
 * @typedef {{ type: 'DataType', name: string, args: number[] }} DataType
 * @typedef {{ type: 'Select', with: WithClause|null, distinct: boolean,
 *   columns: SelectItem[], from: TableRef|SubqueryRef|null, joins: Join[],
 *   where: Expression|null, groupBy: Expression[], having: Expression|null,
 *   setOperations: SetOperation[], orderBy: OrderTerm[], limit: Expression|null,
 *   offset: Expression|null, parenthesized: boolean }} SelectStatement
 * @typedef {{ type: 'WithClause', recursive: boolean, ctes: CTE[] }} WithClause
 * @typedef {{ type: 'CTE', name: Identifier, columns: Identifier[], query: SelectStatement }} CTE
 * @typedef {{ type: 'SelectItem', expression: Expression, alias: Identifier|null }} SelectItem
 * @typedef {{ type: 'SetOperation', operator: string, all: boolean, query: SelectStatement }} SetOperation
 * @typedef {{ type: 'TableRef', name: QualifiedName, alias: Identifier|null }} TableRef
 * @typedef {{ type: 'SubqueryRef', query: SelectStatement, alias: Identifier|null }} SubqueryRef
 * @typedef {{ type: 'Join', joinType: string, table: TableRef|SubqueryRef,
 *   condition: Expression|null, using: Identifier[] }} Join
 * @typedef {{ type: 'OrderTerm', expression: Expression, direction: string|null,
 *   nulls: string|null }} OrderTerm
 * @typedef {{ type: 'ColumnDefinition', name: Identifier, dataType: DataType,
 *   primaryKey: boolean, notNull: boolean, default: Expression|null }} ColumnDefinition
 * @typedef {{ type: 'BinaryExpression'|'UnaryExpression'|'IsNullExpression'|'InExpression'|
 *   'BetweenExpression'|'LikeExpression'|'CaseExpression'|'CastExpression'|'FunctionCall'|
 *   'ScalarSubquery'|'ExistsExpression'|'ColumnRef'|'Star'|'NumberLiteral'|'StringLiteral'|
 *   'BooleanLiteral'|'NullLiteral'|'Parameter' }} Expression
 * @typedef {SelectStatement|CreateTableStatement|DropTableStatement|InsertStatement|
 *   UpdateStatement|DeleteStatement|ExplainStatement} SqlStatement
 * @typedef {{ type: 'CreateTable', table: QualifiedName, ifNotExists: boolean,
 *   columns: ColumnDefinition[] }} CreateTableStatement
 * @typedef {{ type: 'DropTable', table: QualifiedName, ifExists: boolean }} DropTableStatement
 * @typedef {{ type: 'Insert', table: QualifiedName, columns: Identifier[], values: Expression[][] }} InsertStatement
 * @typedef {{ type: 'Update', table: QualifiedName, assignments: Assignment[],
 *   where: Expression|null }} UpdateStatement
 * @typedef {{ type: 'Assignment', column: QualifiedName, value: Expression }} Assignment
 * @typedef {{ type: 'Delete', table: QualifiedName, where: Expression|null }} DeleteStatement
 * @typedef {{ type: 'Explain', analyze: boolean, statement: SqlStatement }} ExplainStatement
 */

export class SqlSyntaxError extends SyntaxError {
  /**
   * @param {string} message
   * @param {string} source
   * @param {SqlPosition} position
   */
  constructor(message, source, position) {
    const lines = source.split(/\r\n|\r|\n/);
    const sourceLine = lines[position.line - 1] ?? '';
    const gutter = String(position.line);
    const caretPadding = [...sourceLine.slice(0, position.col - 1)]
      .map((character) => character === '\t' ? '\t' : ' ')
      .join('');
    const snippet = `${gutter} | ${sourceLine}\n${' '.repeat(gutter.length)} | ${caretPadding}^`;
    super(`SQL syntax error at line ${position.line}, column ${position.col}: ${message}\n${snippet}`);
    this.name = 'SqlSyntaxError';
    this.line = position.line;
    this.col = position.col;
    this.column = position.col;
    this.offset = position.offset;
    this.snippet = snippet;
  }
}

/** @param {string} character @returns {boolean} */
function isIdentifierStart(character) {
  return character !== '' && /[\p{L}_]/u.test(character);
}

/** @param {string} character @returns {boolean} */
function isIdentifierPart(character) {
  return character !== '' && /[\p{L}\p{N}_]/u.test(character);
}

/** @param {string} character @returns {boolean} */
function isDigit(character) {
  return character >= '0' && character <= '9';
}

/** @param {unknown} root @param {string} source */
function assertAstDepth(root, source) {
  const pending = [{ value: root, depth: 1, exiting: false }];
  const active = new WeakSet();
  const seen = new WeakSet();
  while (pending.length > 0) {
    const { value, depth, exiting } = pending.pop();
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    if (exiting) {
      active.delete(value);
      seen.add(value);
      continue;
    }
    if (active.has(value)) {
      throw new SqlSyntaxError('SQL AST must not contain cycles', source, { line: 1, col: 1, offset: 0 });
    }
    if (depth > MAX_NESTING_DEPTH) {
      throw new SqlSyntaxError(`SQL exceeds maximum nesting depth of ${MAX_NESTING_DEPTH}`, source, {
        line: 1, col: 1, offset: 0,
      });
    }
    active.add(value);
    pending.push({ value, depth, exiting: true });
    for (const child of Object.values(value)) {
      if (Array.isArray(child)) {
        for (const item of child) pending.push({ value: item, depth: depth + 1, exiting: false });
      } else {
        pending.push({ value: child, depth: depth + 1, exiting: false });
      }
    }
  }
}

export class SqlLexer {
  /** @param {string} source */
  constructor(source) {
    if (typeof source !== 'string') {
      throw new TypeError('SQL source must be a string');
    }
    this.source = source;
    this.offset = 0;
    this.line = 1;
    this.col = 1;
  }

  /** @returns {SqlPosition} */
  position() {
    return { line: this.line, col: this.col, offset: this.offset };
  }

  /** @param {number} [distance] @returns {string} */
  peek(distance = 0) {
    let index = this.offset;
    for (let count = 0; count < distance; count += 1) {
      const point = this.source.codePointAt(index);
      if (point === undefined) return '';
      index += point > 0xffff ? 2 : 1;
    }
    const point = this.source.codePointAt(index);
    return point === undefined ? '' : String.fromCodePoint(point);
  }

  advance() {
    const point = this.source.codePointAt(this.offset);
    if (point === undefined) return;
    if (point === 13) {
      this.offset += 1;
      if (this.source[this.offset] === '\n') this.offset += 1;
      this.line += 1;
      this.col = 1;
      return;
    }
    this.offset += point > 0xffff ? 2 : 1;
    if (point === 10) {
      this.line += 1;
      this.col = 1;
    } else {
      this.col += 1;
    }
  }

  /**
   * @param {string} message
   * @param {SqlPosition} [position]
   * @returns {SqlSyntaxError}
   */
  error(message, position = this.position()) {
    return new SqlSyntaxError(message, this.source, position);
  }

  /**
   * @param {string} type
   * @param {unknown} value
   * @param {SqlPosition} start
   * @param {number} rawStart
   * @param {{ quoted?: boolean, quote?: string }} [extra]
   * @returns {SqlToken}
   */
  token(type, value, start, rawStart, extra = {}) {
    const end = this.position();
    return {
      type,
      value,
      raw: this.source.slice(rawStart, this.offset),
      line: start.line,
      col: start.col,
      offset: start.offset,
      start,
      end,
      ...extra,
    };
  }

  skipSpaceAndComments() {
    while (true) {
      while (/\s/u.test(this.peek())) this.advance();
      if (this.peek() === '-' && this.peek(1) === '-') {
        while (this.peek() !== '' && this.peek() !== '\n' && this.peek() !== '\r') {
          this.advance();
        }
        continue;
      }
      if (this.peek() === '/' && this.peek(1) === '*') {
        const start = this.position();
        this.advance();
        this.advance();
        while (!(this.peek() === '*' && this.peek(1) === '/')) {
          if (this.peek() === '') throw this.error('Unterminated block comment', start);
          this.advance();
        }
        this.advance();
        this.advance();
        continue;
      }
      return;
    }
  }

  /** @param {SqlPosition} start @param {number} rawStart @returns {SqlToken} */
  scanNumber(start, rawStart) {
    if (this.peek() === '.') this.advance();
    while (isDigit(this.peek())) this.advance();
    if (this.peek() === '.' && this.source[rawStart] !== '.') {
      this.advance();
      while (isDigit(this.peek())) this.advance();
    }
    if (this.peek() === 'e' || this.peek() === 'E') {
      this.advance();
      if (this.peek() === '+' || this.peek() === '-') this.advance();
      if (!isDigit(this.peek())) throw this.error('Expected digits in numeric exponent');
      while (isDigit(this.peek())) this.advance();
    }
    if (isIdentifierStart(this.peek())) {
      throw this.error('Invalid numeric literal followed by an identifier');
    }
    const raw = this.source.slice(rawStart, this.offset);
    const numeric = Number(raw);
    const integerLiteral = !raw.includes('.') && !raw.includes('e') && !raw.includes('E');
    const value = integerLiteral && !Number.isSafeInteger(numeric) ? BigInt(raw) : numeric;
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw this.error(`Numeric literal is outside the finite range: ${raw}`, start);
    }
    return this.token('number', value, start, rawStart);
  }

  /**
   * @param {string} quote
   * @param {SqlPosition} start
   * @param {number} rawStart
   * @returns {SqlToken}
   */
  scanQuoted(quote, start, rawStart) {
    const isString = quote === "'";
    this.advance();
    let value = '';
    while (true) {
      const character = this.peek();
      if (character === '') {
        throw this.error(`Unterminated ${isString ? 'string literal' : 'quoted identifier'}`, start);
      }
      if (character === quote) {
        if (this.peek(1) === quote) {
          value += quote;
          this.advance();
          this.advance();
          continue;
        }
        this.advance();
        return this.token(
          isString ? 'string' : 'identifier',
          value,
          start,
          rawStart,
          isString ? {} : { quoted: true, quote },
        );
      }
      value += character;
      this.advance();
    }
  }

  /** @returns {SqlToken[]} */
  tokenize() {
    const tokens = [];
    while (true) {
      this.skipSpaceAndComments();
      const start = this.position();
      const rawStart = this.offset;
      const character = this.peek();
      if (character === '') {
        tokens.push(this.token('eof', '', start, rawStart));
        return tokens;
      }
      if (isDigit(character) || (character === '.' && isDigit(this.peek(1)))) {
        tokens.push(this.scanNumber(start, rawStart));
        continue;
      }
      if (isIdentifierStart(character)) {
        this.advance();
        while (isIdentifierPart(this.peek())) this.advance();
        const raw = this.source.slice(rawStart, this.offset);
        const upper = raw.toUpperCase();
        if (KEYWORDS.has(upper)) {
          const type = upper === 'TRUE' || upper === 'FALSE'
            ? 'boolean'
            : upper === 'NULL' ? 'null' : 'keyword';
          const value = upper === 'TRUE' ? true : upper === 'FALSE' ? false : upper === 'NULL' ? null : upper;
          tokens.push(this.token(type, value, start, rawStart));
        } else {
          tokens.push(this.token('identifier', raw, start, rawStart, { quoted: false, quote: null }));
        }
        continue;
      }
      if (character === "'" || character === '"' || character === '`') {
        tokens.push(this.scanQuoted(character, start, rawStart));
        continue;
      }
      if (character === '?') {
        this.advance();
        tokens.push(this.token('parameter', null, start, rawStart));
        continue;
      }
      if (character === '$') {
        this.advance();
        if (!isDigit(this.peek())) throw this.error('Expected a parameter number after $');
        while (isDigit(this.peek())) this.advance();
        const raw = this.source.slice(rawStart, this.offset);
        const index = Number(raw.slice(1));
        if (!Number.isSafeInteger(index) || index < 1) {
          throw this.error(`Invalid numbered parameter ${raw}`, start);
        }
        tokens.push(this.token('parameter', index, start, rawStart));
        continue;
      }
      const pair = character + this.peek(1);
      if (['!=', '<>', '<=', '>=', '||'].includes(pair)) {
        this.advance();
        this.advance();
        tokens.push(this.token('operator', pair, start, rawStart));
        continue;
      }
      if (['=', '<', '>', '+', '-', '*', '/', '%'].includes(character)) {
        this.advance();
        tokens.push(this.token('operator', character, start, rawStart));
        continue;
      }
      if (['(', ')', ',', '.', ';'].includes(character)) {
        this.advance();
        tokens.push(this.token('punctuation', character, start, rawStart));
        continue;
      }
      throw this.error(`Unexpected character ${JSON.stringify(character)}`);
    }
  }
}

export { SqlLexer as Lexer };

/** @param {string} source @returns {SqlToken[]} */
export function tokenize(source) {
  return new SqlLexer(source).tokenize();
}

export const lex = tokenize;

export class SqlParser {
  /** @param {string} source */
  constructor(source) {
    this.source = source;
    this.tokens = tokenize(source);
    this.index = 0;
    this.depth = 0;
  }

  _enterDepth() {
    this.depth += 1;
    if (this.depth > MAX_NESTING_DEPTH) this.fail(`SQL exceeds maximum nesting depth of ${MAX_NESTING_DEPTH}`);
  }

  /** @returns {SqlToken} */
  current() {
    return this.tokens[this.index];
  }

  /** @param {number} [distance] @returns {SqlToken} */
  lookahead(distance = 1) {
    return this.tokens[Math.min(this.index + distance, this.tokens.length - 1)];
  }

  advance() {
    const token = this.current();
    if (token.type !== 'eof') this.index += 1;
    return token;
  }

  /** @param {string} value @returns {boolean} */
  at(value) {
    const token = this.current();
    if (['string', 'number', 'boolean', 'null', 'parameter'].includes(token.type)) return false;
    return token.value === value;
  }

  /** @param {string} keyword @returns {boolean} */
  atKeyword(keyword) {
    return this.current().type === 'keyword' && this.current().value === keyword;
  }

  /** @param {string} value @returns {SqlToken|null} */
  match(value) {
    return this.at(value) ? this.advance() : null;
  }

  /** @param {string} keyword @returns {SqlToken|null} */
  matchKeyword(keyword) {
    return this.atKeyword(keyword) ? this.advance() : null;
  }

  /** @param {string} value @returns {SqlToken} */
  expect(value) {
    if (!this.at(value)) this.fail(`Expected ${value}`);
    return this.advance();
  }

  /** @param {string} keyword @returns {SqlToken} */
  expectKeyword(keyword) {
    if (!this.atKeyword(keyword)) this.fail(`Expected ${keyword}`);
    return this.advance();
  }

  /** @param {string} [message] @returns {never} */
  fail(message = 'Unexpected token') {
    const token = this.current();
    const found = token.type === 'eof' ? 'end of input' : JSON.stringify(token.raw);
    throw new SqlSyntaxError(`${message}; found ${found}`, this.source, token.start);
  }

  /** @returns {Identifier} */
  parseIdentifier() {
    const token = this.current();
    if (token.type !== 'identifier') this.fail('Expected an identifier');
    this.advance();
    return {
      type: 'Identifier',
      name: String(token.value),
      quoted: Boolean(token.quoted),
      quote: token.quote ?? null,
    };
  }

  /** @returns {QualifiedName} */
  parseQualifiedName() {
    const parts = [this.parseIdentifier()];
    while (this.match('.')) parts.push(this.parseIdentifier());
    return { type: 'QualifiedName', parts };
  }

  /** @returns {SqlStatement} */
  parse() {
    if (this.current().type === 'eof') this.fail('Expected a SQL statement');
    const statement = this.parseStatement();
    this.match(';');
    if (this.current().type !== 'eof') this.fail('Expected end of input');
    assertAstDepth(statement, this.source);
    return statement;
  }

  /** @returns {Expression} */
  parseExpressionEntry() {
    const expression = this.parseExpression();
    if (this.current().type !== 'eof') this.fail('Expected end of input after expression');
    assertAstDepth(expression, this.source);
    return expression;
  }

  /** @returns {SqlStatement} */
  parseStatement() {
    this._enterDepth();
    try {
      if (this.atKeyword('EXPLAIN')) return this.parseExplain();
      if (this.atKeyword('CREATE')) return this.parseCreateTable();
      if (this.atKeyword('DROP')) return this.parseDropTable();
      if (this.atKeyword('INSERT')) return this.parseInsert();
      if (this.atKeyword('UPDATE')) return this.parseUpdate();
      if (this.atKeyword('DELETE')) return this.parseDelete();
      if (this.atKeyword('SELECT') || this.atKeyword('WITH') || this.at('(')) return this.parseQuery();
      return this.fail('Expected CREATE, DROP, INSERT, UPDATE, DELETE, EXPLAIN, or SELECT');
    } finally {
      this.depth -= 1;
    }
  }

  parseExplain() {
    this.expectKeyword('EXPLAIN');
    const analyze = Boolean(this.matchKeyword('ANALYZE'));
    return { type: 'Explain', analyze, statement: this.parseStatement() };
  }

  parseCreateTable() {
    this.expectKeyword('CREATE');
    this.expectKeyword('TABLE');
    let ifNotExists = false;
    if (this.matchKeyword('IF')) {
      this.expectKeyword('NOT');
      this.expectKeyword('EXISTS');
      ifNotExists = true;
    }
    const table = this.parseQualifiedName();
    this.expect('(');
    const columns = [];
    do {
      columns.push(this.parseColumnDefinition());
    } while (this.match(','));
    this.expect(')');
    return { type: 'CreateTable', table, ifNotExists, columns };
  }

  parseColumnDefinition() {
    const name = this.parseIdentifier();
    const dataType = this.parseDataType();
    let primaryKey = false;
    let notNull = false;
    let defaultValue = null;
    while (true) {
      if (this.matchKeyword('PRIMARY')) {
        if (primaryKey) this.fail('Duplicate PRIMARY KEY constraint');
        this.expectKeyword('KEY');
        primaryKey = true;
      } else if (this.matchKeyword('NOT')) {
        if (notNull) this.fail('Duplicate NOT NULL constraint');
        if (this.current().type !== 'null') this.fail('Expected NULL');
        this.advance();
        notNull = true;
      } else if (this.matchKeyword('DEFAULT')) {
        if (defaultValue !== null) this.fail('Duplicate DEFAULT constraint');
        defaultValue = this.parseExpression();
      } else {
        break;
      }
    }
    return {
      type: 'ColumnDefinition',
      name,
      dataType,
      primaryKey,
      notNull,
      default: defaultValue,
    };
  }

  parseDataType() {
    const token = this.current();
    if (token.type !== 'identifier') this.fail('Expected a data type');
    this.advance();
    let name = token.raw;
    const upper = token.raw.toUpperCase();
    if (upper === 'DOUBLE' && this.current().type === 'identifier' && this.current().raw.toUpperCase() === 'PRECISION') {
      name += ` ${this.advance().raw}`;
    } else if (upper === 'CHARACTER' && this.current().type === 'identifier' && this.current().raw.toUpperCase() === 'VARYING') {
      name += ` ${this.advance().raw}`;
    }
    if ((upper === 'TIMESTAMP' || upper === 'TIME') && (this.atKeyword('WITH') || this.atKeyword('WITHOUT'))) {
      name += ` ${this.advance().raw}`;
      if (this.current().type !== 'identifier' || this.current().raw.toUpperCase() !== 'TIME') {
        this.fail('Expected TIME in time-zone data type');
      }
      name += ` ${this.advance().raw}`;
      if (this.current().type !== 'identifier' || this.current().raw.toUpperCase() !== 'ZONE') {
        this.fail('Expected ZONE in time-zone data type');
      }
      name += ` ${this.advance().raw}`;
    }
    const args = [];
    if (this.match('(')) {
      do {
        const argument = this.current();
        if (argument.type !== 'number' || !Number.isInteger(argument.value) || argument.value < 0) {
          this.fail('Expected a non-negative integer type argument');
        }
        this.advance();
        args.push(argument.value);
      } while (this.match(','));
      this.expect(')');
    }
    return { type: 'DataType', name, args };
  }

  parseDropTable() {
    this.expectKeyword('DROP');
    this.expectKeyword('TABLE');
    let ifExists = false;
    if (this.matchKeyword('IF')) {
      this.expectKeyword('EXISTS');
      ifExists = true;
    }
    return { type: 'DropTable', table: this.parseQualifiedName(), ifExists };
  }

  parseInsert() {
    this.expectKeyword('INSERT');
    this.expectKeyword('INTO');
    const table = this.parseQualifiedName();
    const columns = [];
    if (this.match('(')) {
      do {
        columns.push(this.parseIdentifier());
      } while (this.match(','));
      this.expect(')');
    }
    this.expectKeyword('VALUES');
    const values = [];
    do {
      this.expect('(');
      const row = [];
      if (!this.at(')')) {
        do {
          row.push(this.parseExpression());
        } while (this.match(','));
      }
      if (row.length === 0) this.fail('VALUES rows must contain at least one expression');
      this.expect(')');
      values.push(row);
    } while (this.match(','));
    return { type: 'Insert', table, columns, values };
  }

  parseUpdate() {
    this.expectKeyword('UPDATE');
    const table = this.parseQualifiedName();
    this.expectKeyword('SET');
    const assignments = [];
    do {
      const column = this.parseQualifiedName();
      this.expect('=');
      assignments.push({ type: 'Assignment', column, value: this.parseExpression() });
    } while (this.match(','));
    const where = this.matchKeyword('WHERE') ? this.parseExpression() : null;
    return { type: 'Update', table, assignments, where };
  }

  parseDelete() {
    this.expectKeyword('DELETE');
    this.expectKeyword('FROM');
    const table = this.parseQualifiedName();
    const where = this.matchKeyword('WHERE') ? this.parseExpression() : null;
    return { type: 'Delete', table, where };
  }

  /** @returns {SelectStatement} */
  parseQuery() {
    this._enterDepth();
    try {
      let withClause = null;
      if (this.matchKeyword('WITH')) {
        const recursive = Boolean(this.matchKeyword('RECURSIVE'));
        const ctes = [];
        do {
          const name = this.parseIdentifier();
          const columns = [];
          if (this.match('(')) {
            do {
              columns.push(this.parseIdentifier());
            } while (this.match(','));
            this.expect(')');
          }
          this.expectKeyword('AS');
          this.expect('(');
          const query = this.parseQuery();
          this.expect(')');
          ctes.push({ type: 'CTE', name, columns, query });
        } while (this.match(','));
        withClause = { type: 'WithClause', recursive, ctes };
      }

      const query = this.parseSelectCore();
      if (withClause !== null) {
        if (query.with !== null) this.fail('Unexpected nested WITH clause');
        query.with = withClause;
      }
      const setOperations = [];
      while (this.atKeyword('UNION') || this.atKeyword('INTERSECT') || this.atKeyword('EXCEPT')) {
        const operator = this.advance().value;
        let all = false;
        if (operator === 'UNION') {
          all = Boolean(this.matchKeyword('ALL'));
          if (!all) this.matchKeyword('DISTINCT');
        }
        setOperations.push({ type: 'SetOperation', operator, all, query: this.parseSelectCore() });
        if (setOperations.length > MAX_NESTING_DEPTH) {
          this.fail(`SQL exceeds maximum set operation count of ${MAX_NESTING_DEPTH}`);
        }
      }
      for (const operation of setOperations) query.setOperations.push(operation);
      if (this.matchKeyword('ORDER')) {
        this.expectKeyword('BY');
        for (const term of this.parseOrderTerms()) query.orderBy.push(term);
      }
      if (this.matchKeyword('LIMIT')) {
        query.limit = this.parseExpression();
        if (this.matchKeyword('OFFSET')) query.offset = this.parseExpression();
      }
      return query;
    } finally {
      this.depth -= 1;
    }
  }

  /** @returns {SelectStatement} */
  parseSelectCore() {
    if (this.match('(')) {
      const query = this.parseQuery();
      this.expect(')');
      query.parenthesized = true;
      return query;
    }
    this.expectKeyword('SELECT');
    let distinct = false;
    if (this.matchKeyword('DISTINCT')) distinct = true;
    else this.matchKeyword('ALL');

    const columns = [];
    do {
      const expression = this.match('*')
        ? { type: 'Star', qualifier: null }
        : this.parseExpression();
      let alias = null;
      if (this.matchKeyword('AS')) alias = this.parseIdentifier();
      else if (this.current().type === 'identifier') alias = this.parseIdentifier();
      columns.push({ type: 'SelectItem', expression, alias });
    } while (this.match(','));

    let from = null;
    const joins = [];
    if (this.matchKeyword('FROM')) {
      from = this.parseTableFactor();
      while (true) {
        let joinType = null;
        if (this.match(',')) {
          joinType = 'CROSS';
        } else if (this.matchKeyword('JOIN')) {
          joinType = 'INNER';
        } else if (this.matchKeyword('INNER')) {
          this.expectKeyword('JOIN');
          joinType = 'INNER';
        } else if (this.atKeyword('LEFT') || this.atKeyword('RIGHT') || this.atKeyword('FULL')) {
          joinType = this.advance().value;
          this.matchKeyword('OUTER');
          this.expectKeyword('JOIN');
        } else if (this.matchKeyword('CROSS')) {
          this.expectKeyword('JOIN');
          joinType = 'CROSS';
        }
        if (joinType === null) break;
        const table = this.parseTableFactor();
        let condition = null;
        const using = [];
        if (this.matchKeyword('ON')) {
          condition = this.parseExpression();
        } else if (this.matchKeyword('USING')) {
          this.expect('(');
          do {
            using.push(this.parseIdentifier());
          } while (this.match(','));
          this.expect(')');
        } else if (joinType !== 'CROSS') {
          this.fail(`${joinType} JOIN requires ON or USING`);
        }
        joins.push({ type: 'Join', joinType, table, condition, using });
        if (joins.length > MAX_NESTING_DEPTH) this.fail(`SQL exceeds maximum join count of ${MAX_NESTING_DEPTH}`);
      }
    }
    const where = this.matchKeyword('WHERE') ? this.parseExpression() : null;
    const groupBy = [];
    if (this.matchKeyword('GROUP')) {
      this.expectKeyword('BY');
      do {
        groupBy.push(this.parseExpression());
      } while (this.match(','));
    }
    const having = this.matchKeyword('HAVING') ? this.parseExpression() : null;
    return {
      type: 'Select',
      with: null,
      distinct,
      columns,
      from,
      joins,
      where,
      groupBy,
      having,
      setOperations: [],
      orderBy: [],
      limit: null,
      offset: null,
      parenthesized: false,
    };
  }

  /** @returns {TableRef|SubqueryRef} */
  parseTableFactor() {
    let factor;
    if (this.match('(')) {
      const query = this.parseQuery();
      this.expect(')');
      factor = { type: 'SubqueryRef', query, alias: null };
    } else {
      factor = { type: 'TableRef', name: this.parseQualifiedName(), alias: null };
    }
    if (this.matchKeyword('AS')) factor.alias = this.parseIdentifier();
    else if (this.current().type === 'identifier') factor.alias = this.parseIdentifier();
    return factor;
  }

  /** @returns {OrderTerm[]} */
  parseOrderTerms() {
    const terms = [];
    do {
      const expression = this.parseExpression();
      let direction = null;
      if (this.atKeyword('ASC') || this.atKeyword('DESC')) direction = this.advance().value;
      let nulls = null;
      if (this.matchKeyword('NULLS')) {
        if (!this.atKeyword('FIRST') && !this.atKeyword('LAST')) this.fail('Expected FIRST or LAST');
        nulls = this.advance().value;
      }
      terms.push({ type: 'OrderTerm', expression, direction, nulls });
    } while (this.match(','));
    return terms;
  }

  /** @returns {Expression} */
  parseExpression() {
    this._enterDepth();
    try {
      return this.parseOr();
    } finally {
      this.depth -= 1;
    }
  }

  parseOr() {
    let expression = this.parseAnd();
    while (this.matchKeyword('OR')) {
      expression = { type: 'BinaryExpression', operator: 'OR', left: expression, right: this.parseAnd() };
    }
    return expression;
  }

  parseAnd() {
    let expression = this.parseNot();
    while (this.matchKeyword('AND')) {
      expression = { type: 'BinaryExpression', operator: 'AND', left: expression, right: this.parseNot() };
    }
    return expression;
  }

  parseNot() {
    let count = 0;
    while (this.matchKeyword('NOT')) count += 1;
    let expression = this.parseComparison();
    for (let index = 0; index < count; index += 1) {
      expression = { type: 'UnaryExpression', operator: 'NOT', expression };
    }
    return expression;
  }

  parseComparison() {
    let expression = this.parseAdditive();
    while (true) {
      if (this.current().type === 'operator' && COMPARISON_OPERATORS.has(this.current().value)) {
        const operator = this.advance().value;
        expression = { type: 'BinaryExpression', operator, left: expression, right: this.parseAdditive() };
        continue;
      }
      if (this.matchKeyword('IS')) {
        const negated = Boolean(this.matchKeyword('NOT'));
        if (this.current().type !== 'null') this.fail('Expected NULL after IS');
        this.advance();
        expression = { type: 'IsNullExpression', expression, negated };
        continue;
      }
      let negated = false;
      if (this.atKeyword('NOT') && ['IN', 'BETWEEN', 'LIKE'].includes(this.lookahead().value)) {
        this.advance();
        negated = true;
      }
      if (this.matchKeyword('IN')) {
        this.expect('(');
        let query = null;
        const values = [];
        if (this.atKeyword('SELECT') || this.atKeyword('WITH')) {
          query = this.parseQuery();
        } else if (!this.at(')')) {
          do {
            values.push(this.parseExpression());
          } while (this.match(','));
        }
        this.expect(')');
        expression = { type: 'InExpression', expression, values, query, negated };
        continue;
      }
      if (this.matchKeyword('BETWEEN')) {
        const lower = this.parseAdditive();
        this.expectKeyword('AND');
        const upper = this.parseAdditive();
        expression = { type: 'BetweenExpression', expression, lower, upper, negated };
        continue;
      }
      if (this.matchKeyword('LIKE')) {
        const pattern = this.parseAdditive();
        const escape = this.matchKeyword('ESCAPE') ? this.parseAdditive() : null;
        expression = { type: 'LikeExpression', expression, pattern, escape, negated };
        continue;
      }
      if (negated) this.fail('Expected IN, BETWEEN, or LIKE after NOT');
      break;
    }
    return expression;
  }

  parseAdditive() {
    let expression = this.parseMultiplicative();
    while (this.at('+') || this.at('-') || this.at('||')) {
      const operator = this.advance().value;
      expression = { type: 'BinaryExpression', operator, left: expression, right: this.parseMultiplicative() };
    }
    return expression;
  }

  parseMultiplicative() {
    let expression = this.parseUnary();
    while (this.at('*') || this.at('/') || this.at('%')) {
      const operator = this.advance().value;
      expression = { type: 'BinaryExpression', operator, left: expression, right: this.parseUnary() };
    }
    return expression;
  }

  parseUnary() {
    const operators = [];
    while (this.at('+') || this.at('-')) operators.push(this.advance().value);
    let expression = this.parsePrimary();
    for (let index = operators.length - 1; index >= 0; index -= 1) {
      expression = { type: 'UnaryExpression', operator: operators[index], expression };
    }
    return expression;
  }

  parsePrimary() {
    const token = this.current();
    if (token.type === 'number') {
      this.advance();
      return { type: 'NumberLiteral', value: token.value, raw: token.raw };
    }
    if (token.type === 'string') {
      this.advance();
      return { type: 'StringLiteral', value: token.value };
    }
    if (token.type === 'boolean') {
      this.advance();
      return { type: 'BooleanLiteral', value: token.value };
    }
    if (token.type === 'null') {
      this.advance();
      return { type: 'NullLiteral' };
    }
    if (token.type === 'parameter') {
      this.advance();
      return { type: 'Parameter', index: token.value };
    }
    if (this.matchKeyword('EXISTS')) {
      this.expect('(');
      const query = this.parseQuery();
      this.expect(')');
      return { type: 'ExistsExpression', query };
    }
    if (this.matchKeyword('CASE')) return this.parseCase();
    if (this.matchKeyword('CAST')) {
      this.expect('(');
      const expression = this.parseExpression();
      this.expectKeyword('AS');
      const dataType = this.parseDataType();
      this.expect(')');
      return { type: 'CastExpression', expression, dataType };
    }
    if (this.match('(')) {
      if (this.atKeyword('SELECT') || this.atKeyword('WITH')) {
        const query = this.parseQuery();
        this.expect(')');
        return { type: 'ScalarSubquery', query };
      }
      const expression = this.parseExpression();
      this.expect(')');
      return expression;
    }
    if (token.type === 'identifier') return this.parseColumnOrFunction();
    return this.fail('Expected an expression');
  }

  parseColumnOrFunction() {
    const parts = [this.parseIdentifier()];
    while (this.match('.')) {
      if (this.match('*')) return { type: 'Star', qualifier: parts };
      parts.push(this.parseIdentifier());
    }
    const name = { type: 'QualifiedName', parts };
    if (!this.match('(')) return { type: 'ColumnRef', name };
    let distinct = false;
    let star = false;
    const args = [];
    if (this.match('*')) {
      star = true;
    } else if (!this.at(')')) {
      distinct = Boolean(this.matchKeyword('DISTINCT'));
      if (!distinct) this.matchKeyword('ALL');
      do {
        args.push(this.parseExpression());
      } while (this.match(','));
    }
    this.expect(')');
    let over = null;
    if (this.matchKeyword('OVER')) {
      if (this.match('(')) {
        over = this.parseWindowSpecification();
        this.expect(')');
      } else {
        over = this.parseIdentifier();
      }
    }
    return { type: 'FunctionCall', name, args, distinct, star, over };
  }

  parseWindowSpecification() {
    const partitionBy = [];
    if (this.matchKeyword('PARTITION')) {
      this.expectKeyword('BY');
      do {
        partitionBy.push(this.parseExpression());
      } while (this.match(','));
    }
    const orderBy = [];
    if (this.matchKeyword('ORDER')) {
      this.expectKeyword('BY');
      for (const term of this.parseOrderTerms()) orderBy.push(term);
    }
    let frame = null;
    if (FRAME_UNITS.has(this.current().value)) {
      const unit = this.advance().value;
      const between = Boolean(this.matchKeyword('BETWEEN'));
      const start = this.parseFrameBound();
      let end = null;
      if (between) {
        this.expectKeyword('AND');
        end = this.parseFrameBound();
      }
      let exclusion = null;
      if (this.matchKeyword('EXCLUDE')) {
        if (this.matchKeyword('CURRENT')) {
          this.expectKeyword('ROW');
          exclusion = 'CURRENT ROW';
        } else if (this.matchKeyword('GROUP')) {
          exclusion = 'GROUP';
        } else if (this.matchKeyword('TIES')) {
          exclusion = 'TIES';
        } else if (this.matchKeyword('NO')) {
          this.expectKeyword('OTHERS');
          exclusion = 'NO OTHERS';
        } else {
          this.fail('Expected a window-frame exclusion');
        }
      }
      frame = { type: 'WindowFrame', unit, between, start, end, exclusion };
    }
    return { type: 'WindowSpec', partitionBy, orderBy, frame };
  }

  parseFrameBound() {
    if (this.matchKeyword('UNBOUNDED')) {
      if (!this.atKeyword('PRECEDING') && !this.atKeyword('FOLLOWING')) {
        this.fail('Expected PRECEDING or FOLLOWING');
      }
      return { type: 'FrameBound', kind: `UNBOUNDED ${this.advance().value}`, value: null };
    }
    if (this.matchKeyword('CURRENT')) {
      this.expectKeyword('ROW');
      return { type: 'FrameBound', kind: 'CURRENT ROW', value: null };
    }
    const value = this.parseExpression();
    if (!this.atKeyword('PRECEDING') && !this.atKeyword('FOLLOWING')) {
      this.fail('Expected PRECEDING or FOLLOWING in frame bound');
    }
    return { type: 'FrameBound', kind: this.advance().value, value };
  }

  parseCase() {
    const operand = this.atKeyword('WHEN') ? null : this.parseExpression();
    const whenClauses = [];
    while (this.matchKeyword('WHEN')) {
      const condition = this.parseExpression();
      this.expectKeyword('THEN');
      whenClauses.push({ type: 'WhenClause', condition, result: this.parseExpression() });
    }
    if (whenClauses.length === 0) this.fail('CASE requires at least one WHEN clause');
    const elseExpression = this.matchKeyword('ELSE') ? this.parseExpression() : null;
    this.expectKeyword('END');
    return { type: 'CaseExpression', operand, whenClauses, else: elseExpression };
  }
}

/** @param {string} source @returns {SqlStatement} */
export function parse(source) {
  return new SqlParser(source).parse();
}

/** @param {string} source @returns {Expression} */
export function parseExpression(source) {
  return new SqlParser(source).parseExpressionEntry();
}

export default parse;

/** @param {Identifier} node @returns {string} */
function formatIdentifier(node) {
  if (!node.quoted) return node.name;
  const quote = node.quote === '`' ? '`' : '"';
  return `${quote}${node.name.replaceAll(quote, quote + quote)}${quote}`;
}

/** @param {QualifiedName} node @returns {string} */
function formatQualifiedName(node) {
  return node.parts.map(formatIdentifier).join('.');
}

/** @param {DataType} node @returns {string} */
function formatDataType(node) {
  return `${node.name}${node.args.length > 0 ? `(${node.args.join(', ')})` : ''}`;
}

const PRECEDENCE = {
  OR: 1,
  AND: 2,
  NOT: 3,
  COMPARISON: 4,
  ADDITIVE: 5,
  MULTIPLICATIVE: 6,
  UNARY: 7,
  PRIMARY: 8,
};

/** @param {Expression} node @returns {number} */
function expressionPrecedence(node) {
  switch (node.type) {
    case 'BinaryExpression':
      if (node.operator === 'OR') return PRECEDENCE.OR;
      if (node.operator === 'AND') return PRECEDENCE.AND;
      if (COMPARISON_OPERATORS.has(node.operator)) return PRECEDENCE.COMPARISON;
      if (['+', '-', '||'].includes(node.operator)) return PRECEDENCE.ADDITIVE;
      return PRECEDENCE.MULTIPLICATIVE;
    case 'UnaryExpression':
      return node.operator === 'NOT' ? PRECEDENCE.NOT : PRECEDENCE.UNARY;
    case 'IsNullExpression':
    case 'InExpression':
    case 'BetweenExpression':
    case 'LikeExpression':
      return PRECEDENCE.COMPARISON;
    default:
      return PRECEDENCE.PRIMARY;
  }
}

/**
 * @param {Expression} node
 * @param {number} parentPrecedence
 * @param {boolean} [parenthesizeEqual]
 * @returns {string}
 */
function formatChild(node, parentPrecedence, parenthesizeEqual = false) {
  const sql = formatExpression(node);
  const precedence = expressionPrecedence(node);
  return precedence < parentPrecedence || (parenthesizeEqual && precedence === parentPrecedence)
    ? `(${sql})`
    : sql;
}

/** @param {OrderTerm[]} terms @returns {string} */
function formatOrderTerms(terms) {
  return terms.map((term) => [
    formatExpression(term.expression),
    term.direction,
    term.nulls === null ? null : `NULLS ${term.nulls}`,
  ].filter(Boolean).join(' ')).join(', ');
}

/** @param {WindowFrame} frame @returns {string} */
function formatFrame(frame) {
  const bounds = frame.between
    ? `BETWEEN ${formatFrameBound(frame.start)} AND ${formatFrameBound(frame.end)}`
    : formatFrameBound(frame.start);
  return `${frame.unit} ${bounds}${frame.exclusion === null ? '' : ` EXCLUDE ${frame.exclusion}`}`;
}

/** @param {object} bound @returns {string} */
function formatFrameBound(bound) {
  if (bound.value === null) return bound.kind;
  return `${formatExpression(bound.value)} ${bound.kind}`;
}

/** @param {object} over @returns {string} */
function formatWindow(over) {
  if (over.type === 'Identifier') return formatIdentifier(over);
  const parts = [];
  if (over.partitionBy.length > 0) parts.push(`PARTITION BY ${over.partitionBy.map(formatExpression).join(', ')}`);
  if (over.orderBy.length > 0) parts.push(`ORDER BY ${formatOrderTerms(over.orderBy)}`);
  if (over.frame !== null) parts.push(formatFrame(over.frame));
  return `(${parts.join(' ')})`;
}

/** @param {Expression} node @returns {string} */
function formatExpression(node) {
  switch (node.type) {
    case 'NumberLiteral':
      return node.raw;
    case 'StringLiteral':
      return `'${node.value.replaceAll("'", "''")}'`;
    case 'BooleanLiteral':
      return node.value ? 'TRUE' : 'FALSE';
    case 'NullLiteral':
      return 'NULL';
    case 'Parameter':
      return node.index === null ? '?' : `$${node.index}`;
    case 'ColumnRef':
      return formatQualifiedName(node.name);
    case 'Star':
      return node.qualifier === null ? '*' : `${node.qualifier.map(formatIdentifier).join('.')}.*`;
    case 'UnaryExpression':
      return `${node.operator}${node.operator === 'NOT' ? ' ' : ''}${formatChild(node.expression, expressionPrecedence(node), true)}`;
    case 'BinaryExpression': {
      const precedence = expressionPrecedence(node);
      return `${formatChild(node.left, precedence)} ${node.operator} ${formatChild(node.right, precedence, true)}`;
    }
    case 'IsNullExpression':
      return `${formatChild(node.expression, PRECEDENCE.COMPARISON, true)} IS ${node.negated ? 'NOT ' : ''}NULL`;
    case 'InExpression': {
      const source = node.query === null
        ? node.values.map(formatExpression).join(', ')
        : formatQuery(node.query);
      return `${formatChild(node.expression, PRECEDENCE.COMPARISON, true)} ${node.negated ? 'NOT ' : ''}IN (${source})`;
    }
    case 'BetweenExpression':
      return `${formatChild(node.expression, PRECEDENCE.COMPARISON, true)} ${node.negated ? 'NOT ' : ''}BETWEEN ${formatChild(node.lower, PRECEDENCE.COMPARISON, true)} AND ${formatChild(node.upper, PRECEDENCE.COMPARISON, true)}`;
    case 'LikeExpression':
      return `${formatChild(node.expression, PRECEDENCE.COMPARISON, true)} ${node.negated ? 'NOT ' : ''}LIKE ${formatChild(node.pattern, PRECEDENCE.COMPARISON, true)}${node.escape === null ? '' : ` ESCAPE ${formatChild(node.escape, PRECEDENCE.COMPARISON, true)}`}`;
    case 'CaseExpression':
      return [
        'CASE',
        node.operand === null ? null : formatExpression(node.operand),
        ...node.whenClauses.map((clause) => `WHEN ${formatExpression(clause.condition)} THEN ${formatExpression(clause.result)}`),
        node.else === null ? null : `ELSE ${formatExpression(node.else)}`,
        'END',
      ].filter((part) => part !== null).join(' ');
    case 'CastExpression':
      return `CAST(${formatExpression(node.expression)} AS ${formatDataType(node.dataType)})`;
    case 'FunctionCall': {
      const args = node.star ? '*' : `${node.distinct ? 'DISTINCT ' : ''}${node.args.map(formatExpression).join(', ')}`;
      return `${formatQualifiedName(node.name)}(${args})${node.over === null ? '' : ` OVER ${formatWindow(node.over)}`}`;
    }
    case 'ScalarSubquery':
      return `(${formatQuery(node.query)})`;
    case 'ExistsExpression':
      return `EXISTS (${formatQuery(node.query)})`;
    default:
      throw new TypeError(`Cannot format expression node type ${node.type}`);
  }
}

/** @param {TableRef|SubqueryRef} node @returns {string} */
function formatTableFactor(node) {
  const table = node.type === 'TableRef' ? formatQualifiedName(node.name) : `(${formatQuery(node.query)})`;
  return `${table}${node.alias === null ? '' : ` AS ${formatIdentifier(node.alias)}`}`;
}

/** @param {SelectStatement} node @returns {string} */
function formatQuery(node) {
  const parts = [];
  if (node.with !== null) {
    parts.push(`WITH ${node.with.recursive ? 'RECURSIVE ' : ''}${node.with.ctes.map((cte) => `${formatIdentifier(cte.name)}${cte.columns.length > 0 ? ` (${cte.columns.map(formatIdentifier).join(', ')})` : ''} AS (${formatQuery(cte.query)})`).join(', ')}`);
  }
  const select = [
    `SELECT ${node.distinct ? 'DISTINCT ' : ''}${node.columns.map((item) => `${formatExpression(item.expression)}${item.alias === null ? '' : ` AS ${formatIdentifier(item.alias)}`}`).join(', ')}`,
  ];
  if (node.from !== null) select.push(`FROM ${formatTableFactor(node.from)}`);
  for (const join of node.joins) {
    let sql = `${join.joinType} JOIN ${formatTableFactor(join.table)}`;
    if (join.condition !== null) sql += ` ON ${formatExpression(join.condition)}`;
    else if (join.using.length > 0) sql += ` USING (${join.using.map(formatIdentifier).join(', ')})`;
    select.push(sql);
  }
  if (node.where !== null) select.push(`WHERE ${formatExpression(node.where)}`);
  if (node.groupBy.length > 0) select.push(`GROUP BY ${node.groupBy.map(formatExpression).join(', ')}`);
  if (node.having !== null) select.push(`HAVING ${formatExpression(node.having)}`);
  parts.push(select.join(' '));
  for (const operation of node.setOperations) {
    parts.push(`${operation.operator}${operation.all ? ' ALL' : ''} ${formatQuery(operation.query)}`);
  }
  if (node.orderBy.length > 0) parts.push(`ORDER BY ${formatOrderTerms(node.orderBy)}`);
  if (node.limit !== null) {
    parts.push(`LIMIT ${formatExpression(node.limit)}`);
    if (node.offset !== null) parts.push(`OFFSET ${formatExpression(node.offset)}`);
  }
  const sql = parts.join(' ');
  return node.parenthesized ? `(${sql})` : sql;
}

/**
 * @param {SqlStatement|Expression|ColumnDefinition|OrderTerm} node
 * @returns {string}
 */
export function astToSql(node) {
  if (node === null || typeof node !== 'object' || typeof node.type !== 'string') {
    throw new TypeError('astToSql expects an AST node');
  }
  assertAstDepth(node, '');
  switch (node.type) {
    case 'CreateTable':
      return `CREATE TABLE ${node.ifNotExists ? 'IF NOT EXISTS ' : ''}${formatQualifiedName(node.table)} (${node.columns.map((column) => `${formatIdentifier(column.name)} ${formatDataType(column.dataType)}${column.primaryKey ? ' PRIMARY KEY' : ''}${column.notNull ? ' NOT NULL' : ''}${column.default === null ? '' : ` DEFAULT ${formatExpression(column.default)}`}`).join(', ')})`;
    case 'DropTable':
      return `DROP TABLE ${node.ifExists ? 'IF EXISTS ' : ''}${formatQualifiedName(node.table)}`;
    case 'Insert':
      return `INSERT INTO ${formatQualifiedName(node.table)}${node.columns.length > 0 ? ` (${node.columns.map(formatIdentifier).join(', ')})` : ''} VALUES ${node.values.map((row) => `(${row.map(formatExpression).join(', ')})`).join(', ')}`;
    case 'Update':
      return `UPDATE ${formatQualifiedName(node.table)} SET ${node.assignments.map((assignment) => `${formatQualifiedName(assignment.column)} = ${formatExpression(assignment.value)}`).join(', ')}${node.where === null ? '' : ` WHERE ${formatExpression(node.where)}`}`;
    case 'Delete':
      return `DELETE FROM ${formatQualifiedName(node.table)}${node.where === null ? '' : ` WHERE ${formatExpression(node.where)}`}`;
    case 'Explain':
      return `EXPLAIN ${node.analyze ? 'ANALYZE ' : ''}${astToSql(node.statement)}`;
    case 'Select':
      return formatQuery(node);
    case 'ColumnDefinition':
      return `${formatIdentifier(node.name)} ${formatDataType(node.dataType)}`;
    case 'OrderTerm':
      return formatOrderTerms([node]);
    default:
      return formatExpression(node);
  }
}
