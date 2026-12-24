// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
const IDENTIFIER_START = /[a-zA-Z_:]/;
const IDENTIFIER_PART = /[a-zA-Z0-9_:]/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const DURATION_LITERAL = /^(?:\d+(?:ms|s|m|h|d|w|y))+$/;
const DURATION_PREFIX = /^(?:\d+(?:ms|s|m|h|d|w|y))+/;
const HEX_DIGIT = /[0-9a-fA-F]/;

const DURATION_UNITS = Object.freeze({
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
  y: 31_536_000_000,
});
const DURATION_ORDER = Object.freeze(['y', 'w', 'd', 'h', 'm', 's', 'ms']);
const DURATION_RANK = Object.freeze(Object.fromEntries(DURATION_ORDER.map((unit, index) => [unit, index])));
const KEYWORDS = new Set([
  'and',
  'or',
  'unless',
  'offset',
  'on',
  'ignoring',
  'group_left',
  'group_right',
  'bool',
  'by',
  'without',
]);
const AGGREGATE_OPERATORS = new Set([
  'sum',
  'avg',
  'count',
  'min',
  'max',
  'stddev',
  'stdvar',
  'topk',
  'bottomk',
  'quantile',
  'count_values',
]);
const PARAMETER_AGGREGATES = new Set(['topk', 'bottomk', 'quantile', 'count_values']);
const COMPARISON_OPERATORS = new Set(['==', '!=', '>', '<', '>=', '<=']);
const SET_OPERATORS = new Set(['and', 'or', 'unless']);
const PRECEDENCE = Object.freeze({
  or: 1,
  and: 2,
  unless: 2,
  '==': 3,
  '!=': 3,
  '>': 3,
  '<': 3,
  '>=': 3,
  '<=': 3,
  '+': 4,
  '-': 4,
  '*': 5,
  '/': 5,
  '%': 5,
  '^': 7,
});
const UNARY_PRECEDENCE = 6;
const POSTFIX_PRECEDENCE = 8;
const MAX_NESTING_DEPTH = 200;

/**
 * @typedef {{ line: number, col: number, offset: number }} Position
 * @typedef {{ type: string, value: string | number, raw: string, start: Position, end: Position, line: number, col: number, offset: number }} Token
 * @typedef {{ label: string, operator: '=' | '!=' | '=~' | '!~', value: string }} LabelMatcher
 * @typedef {{ type: 'NumberLiteral', value: number, raw: string }} NumberLiteral
 * @typedef {{ type: 'StringLiteral', value: string }} StringLiteral
 * @typedef {{ type: 'VectorSelector', name: string | null, matchers: LabelMatcher[], offset: number | null, at: number | 'start' | 'end' | null }} VectorSelector
 * @typedef {{ type: 'MatrixSelector', selector: VectorSelector, range: number }} MatrixSelector
 * @typedef {{ type: 'SubqueryExpr', expr: Expression, range: number, step: number | null, offset: number | null, at: number | 'start' | 'end' | null }} SubqueryExpr
 * @typedef {{ type: 'Call', name: string, args: Expression[] }} Call
 * @typedef {{ type: 'AggregateExpr', op: string, expr: Expression, param: Expression | null, grouping: string[] | null, without: boolean }} AggregateExpr
 * @typedef {{ on: boolean, labels: string[], group: 'left' | 'right' | null, include: string[] }} VectorMatching
 * @typedef {{ type: 'BinaryExpr', op: string, left: Expression, right: Expression, matching: VectorMatching | null, bool: boolean }} BinaryExpr
 * @typedef {{ type: 'UnaryExpr', op: '+' | '-', expr: Expression }} UnaryExpr
 * @typedef {{ type: 'ParenExpr', expr: Expression }} ParenExpr
 * @typedef {NumberLiteral | StringLiteral | VectorSelector | MatrixSelector | SubqueryExpr | Call | AggregateExpr | BinaryExpr | UnaryExpr | ParenExpr} Expression
 */

/** @param {string} source @param {number} offset @returns {Position} */
function positionAt(source, offset) {
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < offset; index += 1) {
    if (source[index] === '\n') {
      line += 1;
      lineStart = index + 1;
    }
  }
  return { line, col: offset - lineStart + 1, offset };
}

export class PromQLSyntaxError extends SyntaxError {
  /**
   * @param {string} message
   * @param {string} [source='']
   * @param {Position} [position]
   */
  constructor(message, source = '', position = { line: 1, col: 1, offset: 0 }) {
    const { line, col, offset } = position;
    const lineStart = source.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
    let lineEnd = source.indexOf('\n', offset);
    if (lineEnd === -1) lineEnd = source.length;
    if (lineEnd > lineStart && source[lineEnd - 1] === '\r') lineEnd -= 1;
    const sourceLine = source.slice(lineStart, lineEnd);
    const caretPrefix = sourceLine.slice(0, Math.max(0, col - 1)).replace(/[^\t]/g, ' ');
    super(`${message} at ${line}:${col}\n${sourceLine}\n${caretPrefix}^`);
    this.name = 'PromQLSyntaxError';
    this.reason = message;
    this.line = line;
    this.col = col;
    this.offset = offset;
    this.position = { line, col, offset };
    this.snippet = `${sourceLine}\n${caretPrefix}^`;
  }
}

/**
 * Parse a PromQL duration and return milliseconds.
 *
 * @param {string} text
 * @returns {number}
 */
export function parseDuration(text) {
  if (typeof text !== 'string') {
    throw new TypeError('duration must be a string');
  }
  if (!DURATION_LITERAL.test(text)) {
    throw new PromQLSyntaxError(`Invalid duration ${JSON.stringify(text)}`, text);
  }
  const partPattern = /(\d+)(ms|s|m|h|d|w|y)/g;
  let previousRank = -1;
  let total = 0n;
  let consumed = 0;
  for (const match of text.matchAll(partPattern)) {
    const amount = match[1];
    const unit = match[2];
    const rank = DURATION_RANK[unit];
    if (rank <= previousRank) {
      throw new PromQLSyntaxError(
        `Invalid duration ${JSON.stringify(text)}: units must be ordered from largest to smallest and cannot repeat`,
        text,
      );
    }
    previousRank = rank;
    total += BigInt(amount) * BigInt(DURATION_UNITS[unit]);
    consumed += match[0].length;
  }
  if (consumed !== text.length || total > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new PromQLSyntaxError(`Invalid or out-of-range duration ${JSON.stringify(text)}`, text);
  }
  return Number(total);
}

/**
 * Format a non-negative millisecond duration using PromQL units.
 *
 * @param {number} milliseconds
 * @returns {string}
 */
export function formatDuration(milliseconds) {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) {
    throw new RangeError('duration must be a non-negative safe integer number of milliseconds');
  }
  if (milliseconds === 0) return '0s';
  let remaining = milliseconds;
  let result = '';
  for (const unit of DURATION_ORDER) {
    const unitMilliseconds = DURATION_UNITS[unit];
    const amount = Math.floor(remaining / unitMilliseconds);
    if (amount > 0) {
      result += `${amount}${unit}`;
      remaining %= unitMilliseconds;
    }
  }
  return result;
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
    if (active.has(value)) throw new PromQLSyntaxError('PromQL AST must not contain cycles', source);
    if (depth > MAX_NESTING_DEPTH) {
      throw new PromQLSyntaxError(`PromQL exceeds maximum nesting depth of ${MAX_NESTING_DEPTH}`, source);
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

class Lexer {
  /** @param {string} source */
  constructor(source) {
    this.source = source;
    this.index = 0;
    this.line = 1;
    this.col = 1;
  }

  /** @returns {Position} */
  location() {
    return { line: this.line, col: this.col, offset: this.index };
  }

  /**
   * @param {string} message
   * @param {Position} [position]
   * @returns {PromQLSyntaxError}
   */
  error(message, position = this.location()) {
    return new PromQLSyntaxError(message, this.source, position);
  }

  /** @returns {string} */
  advance() {
    const character = this.source[this.index];
    this.index += 1;
    if (character === '\r') {
      if (this.source[this.index] === '\n') this.index += 1;
      this.line += 1;
      this.col = 1;
    } else if (character === '\n') {
      this.line += 1;
      this.col = 1;
    } else {
      this.col += 1;
    }
    return character;
  }

  /** @returns {void} */
  skipTrivia() {
    while (this.index < this.source.length) {
      const character = this.source[this.index];
      if (/\s/.test(character)) {
        this.advance();
        continue;
      }
      if (character === '#') {
        while (this.index < this.source.length && !/[\r\n]/.test(this.source[this.index])) {
          this.advance();
        }
        continue;
      }
      break;
    }
  }

  /**
   * @param {string} type
   * @param {string | number} value
   * @param {Position} start
   * @returns {Token}
   */
  token(type, value, start) {
    return {
      type,
      value,
      raw: this.source.slice(start.offset, this.index),
      start,
      end: this.location(),
      line: start.line,
      col: start.col,
      offset: start.offset,
    };
  }

  /** @returns {Token} */
  readIdentifier() {
    const start = this.location();
    while (this.index < this.source.length && IDENTIFIER_PART.test(this.source[this.index])) {
      this.advance();
    }
    const value = this.source.slice(start.offset, this.index);
    return this.token(KEYWORDS.has(value) ? 'KEYWORD' : 'IDENTIFIER', value, start);
  }

  /** @returns {Token} */
  readNumber() {
    const start = this.location();
    const remaining = this.source.slice(this.index);
    if (/\d/.test(this.source[this.index])) {
      const durationMatch = remaining.match(DURATION_PREFIX);
      if (durationMatch) {
        const raw = durationMatch[0];
        for (let index = 0; index < raw.length; index += 1) this.advance();
        const next = this.source[this.index];
        if (next !== undefined && (/[a-zA-Z0-9_]/.test(next) || next === '.')) {
          throw this.error(`Invalid duration starting at ${JSON.stringify(raw)}`, start);
        }
        try {
          return this.token('DURATION', parseDuration(raw), start);
        } catch (error) {
          if (error instanceof PromQLSyntaxError) throw this.error(error.reason, start);
          throw error;
        }
      }
    }

    if (this.source[this.index] === '0' && /[xX]/.test(this.source[this.index + 1] ?? '')) {
      this.advance();
      this.advance();
      const digitsStart = this.index;
      while (this.index < this.source.length && HEX_DIGIT.test(this.source[this.index])) {
        this.advance();
      }
      if (this.index === digitsStart) throw this.error('Invalid hexadecimal number: expected a digit', start);
      const next = this.source[this.index];
      if (next !== undefined && (IDENTIFIER_PART.test(next) || next === '.')) {
        throw this.error('Invalid character in hexadecimal number', start);
      }
      const raw = this.source.slice(start.offset, this.index);
      const value = Number(raw);
      if (!Number.isFinite(value)) throw this.error(`Numeric literal is outside the finite range: ${raw}`, start);
      return this.token('NUMBER', value, start);
    }

    if (this.source[this.index] === '.') this.advance();
    while (this.index < this.source.length && /\d/.test(this.source[this.index])) this.advance();
    if (this.source[this.index] === '.') {
      this.advance();
      while (this.index < this.source.length && /\d/.test(this.source[this.index])) this.advance();
    }
    if (/[eE]/.test(this.source[this.index] ?? '')) {
      this.advance();
      if (/[+-]/.test(this.source[this.index] ?? '')) this.advance();
      const exponentStart = this.index;
      while (this.index < this.source.length && /\d/.test(this.source[this.index])) this.advance();
      if (this.index === exponentStart) throw this.error('Invalid number: expected exponent digits', start);
    }
    const next = this.source[this.index];
    if (next !== undefined && IDENTIFIER_START.test(next)) {
      throw this.error('Invalid character in numeric literal', start);
    }
    const raw = this.source.slice(start.offset, this.index);
    const value = Number(raw);
    if (!Number.isFinite(value)) throw this.error(`Numeric literal is outside the finite range: ${raw}`, start);
    return this.token('NUMBER', value, start);
  }

  /**
   * @param {number} digitCount
   * @param {Position} stringStart
   * @returns {number}
   */
  readHexEscape(digitCount, stringStart) {
    let value = 0;
    for (let index = 0; index < digitCount; index += 1) {
      const character = this.source[this.index];
      if (character === undefined || !HEX_DIGIT.test(character)) {
        throw this.error('Invalid string escape: expected hexadecimal digits', stringStart);
      }
      value = value * 16 + Number.parseInt(character, 16);
      this.advance();
    }
    return value;
  }

  /** @returns {Token} */
  readString() {
    const start = this.location();
    const quote = this.advance();
    let value = '';
    while (this.index < this.source.length) {
      const character = this.source[this.index];
      if (character === quote) {
        this.advance();
        return this.token('STRING', value, start);
      }
      if (quote !== '`' && /[\r\n]/.test(character)) {
        throw this.error('Unescaped newline in quoted string', this.location());
      }
      if (quote === '`' || character !== '\\') {
        value += character;
        if (quote === '`' && character === '\r' && this.source[this.index + 1] === '\n') {
          value += '\n';
        }
        this.advance();
        continue;
      }

      this.advance();
      const escape = this.source[this.index];
      if (escape === undefined) throw this.error('Unterminated string escape', start);
      if (/[\r\n]/.test(escape)) throw this.error('Unescaped newline in quoted string', this.location());
      this.advance();
      const simpleEscapes = {
        a: '\x07',
        b: '\b',
        f: '\f',
        n: '\n',
        r: '\r',
        t: '\t',
        v: '\v',
        '\\': '\\',
        "'": "'",
        '"': '"',
        '`': '`',
      };
      if (Object.hasOwn(simpleEscapes, escape)) {
        value += simpleEscapes[escape];
      } else if (/[0-7]/.test(escape)) {
        let octal = escape;
        for (let count = 1; count < 3 && /[0-7]/.test(this.source[this.index] ?? ''); count += 1) {
          octal += this.advance();
        }
        const codePoint = Number.parseInt(octal, 8);
        if (codePoint > 255) throw this.error('Octal string escape exceeds one byte', start);
        value += String.fromCharCode(codePoint);
      } else if (escape === 'x' || escape === 'u' || escape === 'U') {
        const digitCount = escape === 'x' ? 2 : escape === 'u' ? 4 : 8;
        const codePoint = this.readHexEscape(digitCount, start);
        if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
          throw this.error('Invalid Unicode code point in string escape', start);
        }
        value += String.fromCodePoint(codePoint);
      } else {
        throw this.error(`Unknown string escape \\${escape}`, start);
      }
    }
    throw this.error('Unterminated string literal', start);
  }

  /** @returns {Token[]} */
  tokenize() {
    const tokens = [];
    while (this.index < this.source.length) {
      this.skipTrivia();
      if (this.index >= this.source.length) break;
      const start = this.location();
      const character = this.source[this.index];
      if ((character === 'I' && this.source.startsWith('Inf', this.index))
        || (character === 'N' && this.source.startsWith('NaN', this.index))) {
        const raw = character === 'I' ? 'Inf' : 'NaN';
        const following = this.source[this.index + raw.length];
        if (following === undefined || !IDENTIFIER_PART.test(following)) {
          for (let index = 0; index < raw.length; index += 1) this.advance();
          tokens.push(this.token('NUMBER', raw === 'Inf' ? Infinity : Number.NaN, start));
          continue;
        }
      }
      if (IDENTIFIER_START.test(character)
        && !(character === ':' && tokens.at(-1)?.type === 'DURATION')) {
        tokens.push(this.readIdentifier());
        continue;
      }
      if (/\d/.test(character) || (character === '.' && /\d/.test(this.source[this.index + 1] ?? ''))) {
        tokens.push(this.readNumber());
        continue;
      }
      if (character === '"' || character === "'" || character === '`') {
        tokens.push(this.readString());
        continue;
      }
      const pair = this.source.slice(this.index, this.index + 2);
      if (['=~', '!~', '==', '!=', '>=', '<='].includes(pair)) {
        this.advance();
        this.advance();
        tokens.push(this.token('OPERATOR', pair, start));
        continue;
      }
      if (character === '!') throw this.error("Expected '!=' or '!~' after '!'", start);
      if ('+-*/%^>=<@'.includes(character)) {
        this.advance();
        tokens.push(this.token('OPERATOR', character, start));
        continue;
      }
      if ('{}[](),:'.includes(character)) {
        this.advance();
        tokens.push(this.token('PUNCTUATION', character, start));
        continue;
      }
      throw this.error(`Unexpected character ${JSON.stringify(character)}`, start);
    }
    const end = this.location();
    tokens.push({ type: 'EOF', value: '', raw: '', start: end, end, line: end.line, col: end.col, offset: end.offset });
    return tokens;
  }
}

/**
 * Tokenize PromQL source. Comments and whitespace are omitted.
 *
 * @param {string} source
 * @returns {Token[]}
 */
export function tokenizePromQL(source) {
  if (typeof source !== 'string') throw new TypeError('PromQL source must be a string');
  return new Lexer(source).tokenize();
}

/** Alias for tokenizePromQL. */
export const lexPromQL = tokenizePromQL;

class Parser {
  /** @param {string} source */
  constructor(source) {
    this.source = source;
    this.tokens = tokenizePromQL(source);
    this.index = 0;
    this.depth = 0;
  }

  enterDepth() {
    this.depth += 1;
    if (this.depth > MAX_NESTING_DEPTH) {
      throw this.error(`PromQL exceeds maximum nesting depth of ${MAX_NESTING_DEPTH}`);
    }
  }

  /** @returns {Token} */
  current() {
    return this.tokens[this.index];
  }

  /** @param {number} [distance=1] @returns {Token} */
  peek(distance = 1) {
    return this.tokens[Math.min(this.index + distance, this.tokens.length - 1)];
  }

  /** @param {string} value @returns {boolean} */
  check(value) {
    return this.current().value === value;
  }

  /** @returns {Token} */
  consume() {
    const token = this.current();
    if (token.type !== 'EOF') this.index += 1;
    return token;
  }

  /** @param {string} value @returns {Token | null} */
  match(value) {
    return this.check(value) ? this.consume() : null;
  }

  /**
   * @param {string} value
   * @param {string} [description]
   * @returns {Token}
   */
  expect(value, description = JSON.stringify(value)) {
    if (!this.check(value)) {
      throw this.error(`Expected ${description}, found ${this.describe(this.current())}`);
    }
    return this.consume();
  }

  /** @param {Token} token @returns {string} */
  describe(token) {
    return token.type === 'EOF' ? 'end of input' : JSON.stringify(token.raw);
  }

  /**
   * @param {string} message
   * @param {Token} [token]
   * @returns {PromQLSyntaxError}
   */
  error(message, token = this.current()) {
    return new PromQLSyntaxError(message, this.source, token.start);
  }

  /** @returns {string} */
  parseLabelName() {
    const token = this.current();
    if (!['IDENTIFIER', 'KEYWORD'].includes(token.type) || !LABEL_NAME.test(String(token.value))) {
      throw this.error(`Expected a label name, found ${this.describe(token)}`);
    }
    this.consume();
    return String(token.value);
  }

  /** @returns {string[]} */
  parseLabelList() {
    this.expect('(', "'('");
    const labels = [];
    const seen = new Set();
    if (!this.check(')')) {
      while (true) {
        const label = this.parseLabelName();
        if (seen.has(label)) throw this.error(`Duplicate label ${JSON.stringify(label)} in label list`);
        seen.add(label);
        labels.push(label);
        if (!this.match(',')) break;
        if (this.check(')')) break;
      }
    }
    this.expect(')', "')'");
    return labels;
  }

  /** @param {string | null} name @returns {VectorSelector} */
  parseVectorSelector(name) {
    const matchers = [];
    const seen = new Set();
    if (this.match('{')) {
      if (!this.check('}')) {
        while (true) {
          const label = this.parseLabelName();
          if (seen.has(label)) throw this.error(`Duplicate matcher for label ${JSON.stringify(label)}`);
          seen.add(label);
          const operatorToken = this.current();
          if (!['=', '!=', '=~', '!~'].includes(String(operatorToken.value))) {
            throw this.error('Expected a label matcher (=, !=, =~, or !~)', operatorToken);
          }
          this.consume();
          const valueToken = this.current();
          if (valueToken.type !== 'STRING') {
            throw this.error('Expected a string as the label matcher value', valueToken);
          }
          this.consume();
          matchers.push({
            label,
            operator: /** @type {'=' | '!=' | '=~' | '!~'} */ (operatorToken.value),
            value: String(valueToken.value),
          });
          if (!this.match(',')) break;
          if (this.check('}')) break;
        }
      }
      this.expect('}', "'}'");
    }
    if (name === null) {
      if (matchers.length === 0) throw this.error('A bare vector selector requires at least one label matcher');
      if (!matchers.some((matcher) => !['=', '=~'].includes(matcher.operator) || matcher.value !== '')) {
        throw this.error('A bare vector selector requires at least one non-empty matcher');
      }
    }
    return { type: 'VectorSelector', name, matchers, offset: null, at: null };
  }

  /** @returns {AggregateExpr} */
  parseAggregate() {
    const operatorToken = this.consume();
    const op = String(operatorToken.value);
    let grouping = null;
    let without = false;
    const parseGrouping = () => {
      without = this.check('without');
      this.consume();
      grouping = this.parseLabelList();
    };
    if (this.check('by') || this.check('without')) parseGrouping();
    this.expect('(', "'(' after aggregation operator");
    const args = [];
    if (!this.check(')')) {
      while (true) {
        args.push(this.parseExpression());
        if (!this.match(',')) break;
      }
    }
    this.expect(')', "')' after aggregation arguments");
    if (grouping === null && (this.check('by') || this.check('without'))) parseGrouping();
    else if (this.check('by') || this.check('without')) throw this.error('Aggregation grouping was specified twice');

    const expectedArguments = PARAMETER_AGGREGATES.has(op) ? 2 : 1;
    if (args.length !== expectedArguments) {
      throw this.error(`${op} expects ${expectedArguments} argument${expectedArguments === 1 ? '' : 's'}, found ${args.length}`, operatorToken);
    }
    const param = PARAMETER_AGGREGATES.has(op) ? args[0] : null;
    const expr = PARAMETER_AGGREGATES.has(op) ? args[1] : args[0];
    if (op === 'count_values' && param.type !== 'StringLiteral') {
      throw this.error('count_values requires a string label name as its first argument', operatorToken);
    }
    return { type: 'AggregateExpr', op, expr, param, grouping, without };
  }

  /** @returns {Expression} */
  parsePrimary() {
    const token = this.current();
    if (token.type === 'NUMBER') {
      this.consume();
      return { type: 'NumberLiteral', value: Number(token.value), raw: token.raw };
    }
    if (token.type === 'STRING') {
      this.consume();
      return { type: 'StringLiteral', value: String(token.value) };
    }
    if (this.match('(')) {
      const expr = this.parseExpression();
      this.expect(')', "')' after parenthesized expression");
      return { type: 'ParenExpr', expr };
    }
    if (this.check('{')) return this.parseVectorSelector(null);
    if (token.type === 'IDENTIFIER') {
      if (AGGREGATE_OPERATORS.has(String(token.value))
        && (['(', 'by', 'without'].includes(String(this.peek().value)))) {
        return this.parseAggregate();
      }
      const name = String(this.consume().value);
      if (this.match('(')) {
        const args = [];
        if (!this.check(')')) {
          while (true) {
            args.push(this.parseExpression());
            if (!this.match(',')) break;
          }
        }
        this.expect(')', "')' after function arguments");
        return { type: 'Call', name, args };
      }
      return this.parseVectorSelector(name);
    }
    throw this.error(`Expected an expression, found ${this.describe(token)}`);
  }

  /** @param {Expression} expression @returns {VectorSelector | SubqueryExpr} */
  modifierTarget(expression) {
    if (expression.type === 'MatrixSelector') return expression.selector;
    if (expression.type === 'VectorSelector' || expression.type === 'SubqueryExpr') return expression;
    throw this.error('offset and @ modifiers require a vector selector or subquery');
  }

  /** @returns {number} */
  parseOffsetDuration() {
    let sign = 1;
    if (this.check('+') || this.check('-')) {
      if (this.consume().value === '-') sign = -1;
    }
    const duration = this.current();
    if (duration.type !== 'DURATION') throw this.error('Expected a duration after offset', duration);
    this.consume();
    const value = sign * Number(duration.value);
    return value === 0 ? 0 : value;
  }

  /** @returns {number | 'start' | 'end'} */
  parseAtValue() {
    if (this.current().type === 'IDENTIFIER' && ['start', 'end'].includes(String(this.current().value))) {
      const value = String(this.consume().value);
      this.expect('(', "'(' after @ modifier function");
      this.expect(')', "')' after @ modifier function");
      return /** @type {'start' | 'end'} */ (value);
    }
    let sign = 1;
    if (this.check('+') || this.check('-')) {
      if (this.consume().value === '-') sign = -1;
    }
    const token = this.current();
    if (token.type !== 'NUMBER' || !Number.isFinite(Number(token.value))) {
      throw this.error('Expected a finite timestamp, start(), or end() after @', token);
    }
    this.consume();
    const value = sign * Number(token.value);
    return value === 0 ? 0 : value;
  }

  /** @param {Expression} expression @returns {Expression} */
  parsePostfix(expression) {
    let result = expression;
    if (this.match('[')) {
      const rangeToken = this.current();
      if (rangeToken.type !== 'DURATION') throw this.error('Expected a duration in range or subquery selector', rangeToken);
      this.consume();
      const range = Number(rangeToken.value);
      if (range <= 0) throw this.error('Range and subquery durations must be greater than zero', rangeToken);
      if (this.match(']')) {
        if (result.type !== 'VectorSelector') {
          throw this.error('A range selector requires an instant vector selector', rangeToken);
        }
        result = { type: 'MatrixSelector', selector: result, range };
      } else {
        this.expect(':', "']' or ':' in subquery selector");
        if (result.type === 'MatrixSelector') throw this.error('A range vector cannot be used as a subquery', rangeToken);
        let step = null;
        if (this.current().type === 'DURATION') {
          step = Number(this.consume().value);
        } else if (!this.check(']')) {
          throw this.error('Expected a subquery step duration or ]');
        }
        this.expect(']', "']' after subquery selector");
        result = { type: 'SubqueryExpr', expr: result, range, step, offset: null, at: null };
      }
    }

    while (this.check('offset') || this.check('@')) {
      const modifier = this.consume();
      const target = this.modifierTarget(result);
      if (modifier.value === 'offset') {
        if (target.offset !== null) throw this.error('Duplicate offset modifier', modifier);
        target.offset = this.parseOffsetDuration();
      } else {
        if (target.at !== null) throw this.error('Duplicate @ modifier', modifier);
        target.at = this.parseAtValue();
      }
    }
    return result;
  }

  /** @returns {Expression} */
  parseUnary() {
    if (this.check('+') || this.check('-')) {
      const operator = this.consume();
      return { type: 'UnaryExpr', op: /** @type {'+' | '-'} */ (operator.value), expr: this.parseExpression(UNARY_PRECEDENCE) };
    }
    return this.parsePostfix(this.parsePrimary());
  }

  /** @returns {{ matching: VectorMatching | null, bool: boolean }} */
  parseBinaryModifiers(operator) {
    let bool = false;
    let matching = null;
    let hasMatchingClause = false;
    while (['bool', 'on', 'ignoring', 'group_left', 'group_right'].includes(String(this.current().value))) {
      const modifier = this.consume();
      if (modifier.value === 'bool') {
        if (bool) throw this.error('Duplicate bool modifier', modifier);
        if (!COMPARISON_OPERATORS.has(operator)) throw this.error('bool is only valid for comparison operators', modifier);
        bool = true;
      } else if (modifier.value === 'on' || modifier.value === 'ignoring') {
        if (hasMatchingClause) throw this.error('Duplicate on/ignoring clause', modifier);
        hasMatchingClause = true;
        matching = {
          on: modifier.value === 'on',
          labels: this.parseLabelList(),
          group: matching?.group ?? null,
          include: matching?.include ?? [],
        };
      } else {
        if (matching?.group) throw this.error('Duplicate group_left/group_right modifier', modifier);
        if (SET_OPERATORS.has(operator)) throw this.error('group_left/group_right cannot be used with set operators', modifier);
        const group = modifier.value === 'group_left' ? 'left' : 'right';
        const include = this.parseLabelList();
        matching = {
          on: matching?.on ?? false,
          labels: matching?.labels ?? [],
          group,
          include,
        };
      }
    }
    if (matching?.group && !hasMatchingClause) {
      throw this.error('group_left/group_right requires on or ignoring');
    }
    return { matching, bool };
  }

  /** @param {number} [minimumPrecedence=1] @returns {Expression} */
  parseExpression(minimumPrecedence = 1) {
    this.enterDepth();
    try {
      let left = this.parseUnary();
      while (true) {
        const operatorToken = this.current();
        const operator = String(operatorToken.value);
        const precedence = PRECEDENCE[operator];
        if (precedence === undefined || precedence < minimumPrecedence) break;
        this.consume();
        const { matching, bool } = this.parseBinaryModifiers(operator);
        const right = this.parseExpression(operator === '^' ? precedence : precedence + 1);
        left = { type: 'BinaryExpr', op: operator, left, right, matching, bool };
      }
      return left;
    } finally {
      this.depth -= 1;
    }
  }

  /** @returns {Expression} */
  parse() {
    if (this.current().type === 'EOF') throw this.error('Expected an expression, found end of input');
    const expression = this.parseExpression();
    if (this.current().type !== 'EOF') {
      throw this.error(`Unexpected token ${this.describe(this.current())} after expression`);
    }
    return expression;
  }
}

/**
 * Parse one PromQL expression into an AST.
 *
 * @param {string} source
 * @returns {Expression}
 */
export function parsePromQL(source) {
  if (typeof source !== 'string') throw new TypeError('PromQL source must be a string');
  const ast = new Parser(source).parse();
  assertAstDepth(ast, source);
  return ast;
}

/** @param {string} value @returns {string} */
function quoteString(value) {
  return JSON.stringify(value);
}

/**
 * @param {number | 'start' | 'end' | null} at
 * @param {number | null} offset
 * @returns {string}
 */
function formatModifiers(at, offset) {
  let result = '';
  if (offset !== null) {
    const sign = offset < 0 ? '-' : '';
    result += ` offset ${sign}${formatDuration(Math.abs(offset))}`;
  }
  if (at !== null) result += ` @ ${typeof at === 'number' ? String(at) : `${at}()`}`;
  return result;
}

/** @param {VectorSelector} node @returns {string} */
function formatVectorBase(node) {
  const matchers = node.matchers.map((matcher) => `${matcher.label}${matcher.operator}${quoteString(matcher.value)}`);
  if (node.name !== null && matchers.length === 0) return node.name;
  return `${node.name ?? ''}{${matchers.join(', ')}}`;
}

/** @param {Expression} node @returns {number} */
function expressionPrecedence(node) {
  if (node.type === 'BinaryExpr') return PRECEDENCE[node.op];
  if (node.type === 'UnaryExpr') return UNARY_PRECEDENCE;
  if (node.type === 'MatrixSelector' || node.type === 'SubqueryExpr') return POSTFIX_PRECEDENCE;
  return POSTFIX_PRECEDENCE + 1;
}

/** @param {Expression} node @returns {string} */
function formatNode(node) {
  switch (node.type) {
    case 'NumberLiteral':
      return node.raw ?? (Number.isNaN(node.value) ? 'NaN' : node.value === Infinity ? 'Inf' : String(node.value));
    case 'StringLiteral':
      return quoteString(node.value);
    case 'VectorSelector':
      return `${formatVectorBase(node)}${formatModifiers(node.at, node.offset)}`;
    case 'MatrixSelector':
      return `${formatVectorBase(node.selector)}[${formatDuration(node.range)}]${formatModifiers(node.selector.at, node.selector.offset)}`;
    case 'SubqueryExpr': {
      const expression = formatInContext(node.expr, POSTFIX_PRECEDENCE, 'none', null);
      const step = node.step === null ? '' : formatDuration(node.step);
      return `${expression}[${formatDuration(node.range)}:${step}]${formatModifiers(node.at, node.offset)}`;
    }
    case 'Call':
      return `${node.name}(${node.args.map((argument) => formatNode(argument)).join(', ')})`;
    case 'AggregateExpr': {
      const args = node.param === null ? [node.expr] : [node.param, node.expr];
      const grouping = node.grouping === null
        ? ''
        : ` ${node.without ? 'without' : 'by'} (${node.grouping.join(', ')})`;
      return `${node.op}${grouping}(${args.map((argument) => formatNode(argument)).join(', ')})`;
    }
    case 'UnaryExpr':
      return `${node.op}${formatInContext(node.expr, UNARY_PRECEDENCE, 'right', node.op)}`;
    case 'ParenExpr':
      return `(${formatNode(node.expr)})`;
    case 'BinaryExpr': {
      const left = formatInContext(node.left, PRECEDENCE[node.op], 'left', node.op);
      const right = formatInContext(node.right, PRECEDENCE[node.op], 'right', node.op);
      let modifiers = node.bool ? ' bool' : '';
      if (node.matching !== null) {
        modifiers += ` ${node.matching.on ? 'on' : 'ignoring'}(${node.matching.labels.join(', ')})`;
        if (node.matching.group !== null) {
          modifiers += ` group_${node.matching.group}(${node.matching.include.join(', ')})`;
        }
      }
      return `${left} ${node.op}${modifiers} ${right}`;
    }
    default:
      throw new TypeError(`Unknown PromQL AST node type ${JSON.stringify(node?.type)}`);
  }
}

/**
 * @param {Expression} node
 * @param {number} parentPrecedence
 * @param {'left' | 'right' | 'none'} side
 * @param {string | null} parentOperator
 * @returns {string}
 */
function formatInContext(node, parentPrecedence, side, parentOperator) {
  const text = formatNode(node);
  const precedence = expressionPrecedence(node);
  let parentheses = precedence < parentPrecedence;
  if (node.type === 'UnaryExpr' && parentOperator === '^' && side === 'right') {
    parentheses = false;
  }
  if (node.type === 'BinaryExpr' && precedence === parentPrecedence) {
    parentheses = parentOperator === '^' ? side === 'left' : side === 'right';
  }
  return parentheses ? `(${text})` : text;
}

/**
 * Print an AST as canonical PromQL. parsePromQL(formatPromQL(ast)) preserves the AST.
 *
 * @param {Expression} ast
 * @returns {string}
 */
export function formatPromQL(ast) {
  if (ast === null || typeof ast !== 'object') throw new TypeError('PromQL AST must be an object');
  assertAstDepth(ast, '');
  return formatNode(ast);
}
