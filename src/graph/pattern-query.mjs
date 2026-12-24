// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { GraphStoreError } from './graph-store.mjs';

/** @typedef {import('./graph-store.mjs').GraphStore} GraphStore */
/** @typedef {import('./graph-store.mjs').Vertex} Vertex */
/** @typedef {import('./graph-store.mjs').Edge} Edge */
/** @typedef {{ type: string, value?: any, position: number }} Token */
/** @typedef {Map<string, Vertex | Edge>} Bindings */

const MAX_QUERY_DEPTH = 200;
const NUMBER_PATTERN = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const IDENTIFIER_PATTERN = /[$_\p{L}][$_\p{L}\p{N}]*/uy;

/** @param {any} root */
function assertQueryDepth(root) {
  if (root?.type === 'match') {
    for (const path of root.patterns ?? []) {
      if (path.relationships.length > MAX_QUERY_DEPTH) {
        throw new SyntaxError(`pattern path length exceeds maximum of ${MAX_QUERY_DEPTH} relationships`);
      }
    }
  }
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
    if (active.has(value)) throw new SyntaxError('pattern query AST must not contain cycles');
    if (depth > MAX_QUERY_DEPTH) throw new SyntaxError(`pattern query exceeds maximum nesting depth of ${MAX_QUERY_DEPTH}`);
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

/** @param {object} object @param {string} key @param {any} value */
function setOwn(object, key, value) {
  Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true });
}

/** @param {string} query @returns {Token[]} */
function lex(query) {
  if (typeof query !== 'string') throw new TypeError('pattern query must be a string');
  const tokens = [];
  let index = 0;
  while (index < query.length) {
    const character = query[index];
    if (/\s/u.test(character)) {
      index += 1;
      continue;
    }
    if (character === '/' && query[index + 1] === '/') {
      index += 2;
      while (index < query.length && query[index] !== '\n') index += 1;
      continue;
    }
    if (character === "'" || character === '"') {
      const quote = character;
      const start = index++;
      let value = '';
      let closed = false;
      while (index < query.length) {
        const current = query[index++];
        if (current === quote) {
          closed = true;
          break;
        }
        if (current !== '\\') {
          value += current;
          continue;
        }
        if (index >= query.length) break;
        const escaped = query[index++];
        const escapes = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '\\': '\\', '/': '/', "'": "'", '"': '"' };
        if (escaped === 'u') {
          const hexadecimal = query.slice(index, index + 4);
          if (!/^[0-9a-f]{4}$/iu.test(hexadecimal)) throw new SyntaxError(`Invalid Unicode escape at ${index - 2}`);
          value += String.fromCharCode(Number.parseInt(hexadecimal, 16));
          index += 4;
        } else if (Object.hasOwn(escapes, escaped)) {
          value += escapes[escaped];
        } else {
          throw new SyntaxError(`Invalid string escape at ${index - 2}`);
        }
      }
      if (!closed) throw new SyntaxError(`Unterminated string at ${start}`);
      tokens.push({ type: 'string', value, position: start });
      continue;
    }
    if (/\d/u.test(character) || (character === '.' && /\d/u.test(query[index + 1]))) {
      const start = index;
      NUMBER_PATTERN.lastIndex = index;
      const match = NUMBER_PATTERN.exec(query);
      const raw = match[0];
      index += raw.length;
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new SyntaxError(`Invalid number at ${start}`);
      tokens.push({ type: 'number', value, position: start });
      continue;
    }
    if (character === '$') {
      const start = index++;
      IDENTIFIER_PATTERN.lastIndex = index;
      const match = IDENTIFIER_PATTERN.exec(query);
      if (match === null) throw new SyntaxError(`Expected parameter name at ${start}`);
      tokens.push({ type: 'parameter', value: match[0], position: start });
      index += match[0].length;
      continue;
    }
    IDENTIFIER_PATTERN.lastIndex = index;
    const identifier = IDENTIFIER_PATTERN.exec(query);
    if (identifier !== null && /[\p{L}_]/u.test(character)) {
      tokens.push({ type: 'identifier', value: identifier[0], position: index });
      index += identifier[0].length;
      continue;
    }
    const pair = query.slice(index, index + 2);
    if (['->', '<-', '<=', '>=', '<>', '!=', '=='].includes(pair)) {
      tokens.push({ type: 'punct', value: pair, position: index });
      index += 2;
      continue;
    }
    if ('(){}[]:,.|-+=<>*/%'.includes(character)) {
      tokens.push({ type: 'punct', value: character, position: index });
      index += 1;
      continue;
    }
    throw new SyntaxError(`Unexpected character ${JSON.stringify(character)} at ${index}`);
  }
  tokens.push({ type: 'eof', value: '<eof>', position: query.length });
  return tokens;
}

class Parser {
  /** @param {string} query */
  constructor(query) {
    this.query = query;
    this.tokens = lex(query);
    this.index = 0;
    this.anonymous = 0;
    this.depth = 0;
  }

  enterDepth() {
    this.depth += 1;
    if (this.depth > MAX_QUERY_DEPTH) throw new SyntaxError(`pattern query exceeds maximum nesting depth of ${MAX_QUERY_DEPTH}`);
  }

  peek(offset = 0) { return this.tokens[this.index + offset]; }

  /** @param {string} value */
  matches(value) {
    const token = this.peek();
    return token.type === 'punct' ? token.value === value
      : token.type === 'identifier' && token.value.toUpperCase() === value.toUpperCase();
  }

  /** @param {string} value */
  consume(value) {
    if (!this.matches(value)) return false;
    this.index += 1;
    return true;
  }

  /** @param {string} value */
  expect(value) {
    if (!this.consume(value)) {
      throw new SyntaxError(`Expected ${value} at ${this.peek().position}, found ${String(this.peek().value)}`);
    }
  }

  /** @param {string} [name='identifier'] */
  expectIdentifier(name = 'identifier') {
    const token = this.peek();
    if (token.type !== 'identifier') throw new SyntaxError(`Expected ${name} at ${token.position}`);
    this.index += 1;
    return token.value;
  }

  parse() {
    this.expect('MATCH');
    const patterns = [this.parsePath()];
    while (this.consume(',')) patterns.push(this.parsePath());
    let where = null;
    if (this.consume('WHERE')) where = this.parseExpression();
    this.expect('RETURN');
    const distinct = this.consume('DISTINCT');
    const returning = [];
    do {
      if (this.consume('*')) returning.push({ type: 'star', name: '*' });
      else {
        const expression = this.parseExpression();
        let name = expressionName(expression);
        if (this.consume('AS')) name = this.expectIdentifier('return alias');
        returning.push({ type: 'expression', expression, name });
      }
    } while (this.consume(','));
    const orderBy = [];
    if (this.consume('ORDER')) {
      this.expect('BY');
      do {
        const expression = this.parseExpression();
        const descending = this.consume('DESC');
        if (!descending) this.consume('ASC');
        orderBy.push({ expression, descending });
      } while (this.consume(','));
    }
    let skip = null;
    let limit = null;
    if (this.consume('SKIP')) skip = this.parseExpression();
    if (this.consume('LIMIT')) limit = this.parseExpression();
    if (this.peek().type !== 'eof') {
      throw new SyntaxError(`Unexpected token ${String(this.peek().value)} at ${this.peek().position}`);
    }
    return { type: 'match', patterns, where, returning, distinct, orderBy, skip, limit };
  }

  parsePath() {
    const nodes = [this.parseNode()];
    const relationships = [];
    while (this.matches('-') || this.matches('<-')) {
      relationships.push(this.parseRelationship());
      if (relationships.length > MAX_QUERY_DEPTH) {
        throw new SyntaxError(`pattern path length exceeds maximum of ${MAX_QUERY_DEPTH} relationships`);
      }
      nodes.push(this.parseNode());
    }
    return { nodes, relationships };
  }

  parseNode() {
    this.expect('(');
    let variable = null;
    if (this.peek().type === 'identifier') variable = this.expectIdentifier('node variable');
    variable ??= `\0node${this.anonymous++}`;
    const labels = [];
    while (this.consume(':')) labels.push(this.expectIdentifier('node label'));
    const properties = this.consume('{') ? this.parseObjectLiteral() : {};
    this.expect(')');
    return { variable, labels, properties };
  }

  parseRelationship() {
    let direction;
    if (this.consume('<-')) direction = 'in';
    else {
      this.expect('-');
      direction = 'out';
    }
    let variable = `\0edge${this.anonymous++}`;
    let labels = [];
    let properties = {};
    if (this.consume('[')) {
      if (this.peek().type === 'identifier') variable = this.expectIdentifier('relationship variable');
      if (this.consume(':')) {
        labels.push(this.expectIdentifier('relationship label'));
        while (this.consume('|')) {
          this.consume(':');
          labels.push(this.expectIdentifier('relationship label'));
        }
      }
      if (this.consume('{')) properties = this.parseObjectLiteral();
      this.expect(']');
    }
    if (direction === 'in') {
      this.expect('-');
    } else if (!this.consume('->')) {
      this.expect('-');
      if (!this.consume('>')) direction = 'both';
    }
    return { variable, labels, properties, direction };
  }

  parseObjectLiteral() {
    const result = {};
    if (this.consume('}')) return result;
    do {
      const key = this.peek().type === 'string' ? this.peek().value : this.expectIdentifier('property key');
      if (this.peek().type === 'string') this.index += 1;
      this.expect(':');
      setOwn(result, key, this.parseLiteral());
    } while (this.consume(','));
    this.expect('}');
    return result;
  }

  parseLiteral() {
    this.enterDepth();
    try {
      if (this.consume('-')) {
        const token = this.peek();
        if (token.type !== 'number') throw new SyntaxError(`Expected number at ${token.position}`);
        this.index += 1;
        return -token.value;
      }
      const token = this.peek();
      if (token.type === 'string' || token.type === 'number') {
        this.index += 1;
        return token.value;
      }
      if (this.consume('true')) return true;
      if (this.consume('false')) return false;
      if (this.consume('null')) return null;
      if (this.consume('[')) {
        const values = [];
        if (!this.consume(']')) {
          do values.push(this.parseLiteral()); while (this.consume(','));
          this.expect(']');
        }
        return values;
      }
      if (this.consume('{')) return this.parseObjectLiteral();
      throw new SyntaxError(`Expected literal at ${token.position}`);
    } finally {
      this.depth -= 1;
    }
  }

  parseExpression() {
    this.enterDepth();
    try {
      return this.parseOr();
    } finally {
      this.depth -= 1;
    }
  }

  parseOr() {
    let left = this.parseAnd();
    while (this.consume('OR')) left = { type: 'binary', operator: 'OR', left, right: this.parseAnd() };
    return left;
  }

  parseAnd() {
    let left = this.parseNot();
    while (this.consume('AND')) left = { type: 'binary', operator: 'AND', left, right: this.parseNot() };
    return left;
  }

  parseNot() {
    let count = 0;
    while (this.consume('NOT')) count += 1;
    let expression = this.parseComparison();
    for (let index = 0; index < count; index += 1) {
      expression = { type: 'unary', operator: 'NOT', value: expression };
    }
    return expression;
  }

  parseComparison() {
    let left = this.parseAdditive();
    if (['=', '==', '!=', '<>', '<', '<=', '>', '>='].includes(this.peek().value)) {
      const operator = this.peek().value;
      this.index += 1;
      return { type: 'binary', operator, left, right: this.parseAdditive() };
    }
    if (this.consume('IN')) return { type: 'binary', operator: 'IN', left, right: this.parseAdditive() };
    if (this.consume('CONTAINS')) return { type: 'binary', operator: 'CONTAINS', left, right: this.parseAdditive() };
    if (this.consume('STARTS')) {
      this.expect('WITH');
      return { type: 'binary', operator: 'STARTS WITH', left, right: this.parseAdditive() };
    }
    if (this.consume('ENDS')) {
      this.expect('WITH');
      return { type: 'binary', operator: 'ENDS WITH', left, right: this.parseAdditive() };
    }
    if (this.consume('IS')) {
      const negated = this.consume('NOT');
      this.expect('NULL');
      return { type: 'unary', operator: negated ? 'IS NOT NULL' : 'IS NULL', value: left };
    }
    return left;
  }

  parseAdditive() {
    let left = this.parseMultiplicative();
    while (this.matches('+') || this.matches('-')) {
      const operator = this.peek().value;
      this.index += 1;
      left = { type: 'binary', operator, left, right: this.parseMultiplicative() };
    }
    return left;
  }

  parseMultiplicative() {
    let left = this.parseUnary();
    while (this.matches('*') || this.matches('/') || this.matches('%')) {
      const operator = this.peek().value;
      this.index += 1;
      left = { type: 'binary', operator, left, right: this.parseUnary() };
    }
    return left;
  }

  parseUnary() {
    const operators = [];
    while (this.matches('+') || this.matches('-')) {
      operators.push(this.peek().value);
      this.index += 1;
    }
    let expression = this.parsePrimary();
    for (let index = operators.length - 1; index >= 0; index -= 1) {
      expression = { type: 'unary', operator: operators[index], value: expression };
    }
    return expression;
  }

  parsePrimary() {
    const token = this.peek();
    if (token.type === 'number' || token.type === 'string') {
      this.index += 1;
      return { type: 'literal', value: token.value };
    }
    if (this.consume('true')) return { type: 'literal', value: true };
    if (this.consume('false')) return { type: 'literal', value: false };
    if (this.consume('null')) return { type: 'literal', value: null };
    if (token.type === 'parameter') {
      this.index += 1;
      return { type: 'parameter', name: token.value };
    }
    if (this.consume('(')) {
      const expression = this.parseExpression();
      this.expect(')');
      return expression;
    }
    if (this.consume('[')) {
      const values = [];
      if (!this.consume(']')) {
        do values.push(this.parseExpression()); while (this.consume(','));
        this.expect(']');
      }
      return { type: 'list', values };
    }
    if (token.type === 'identifier') {
      const name = this.expectIdentifier();
      if (this.consume('(')) {
        const distinct = this.consume('DISTINCT');
        const args = [];
        if (!this.consume(')')) {
          if (this.consume('*')) args.push({ type: 'star' });
          else {
            do args.push(this.parseExpression()); while (this.consume(','));
          }
          this.expect(')');
        }
        return { type: 'function', name: name.toLowerCase(), args, distinct };
      }
      const parts = [name];
      while (this.consume('.')) parts.push(this.expectIdentifier('property name'));
      return { type: 'reference', parts };
    }
    if (this.consume('*')) return { type: 'star' };
    throw new SyntaxError(`Expected expression at ${token.position}`);
  }
}

/** @param {any} expression @returns {string} */
function expressionName(expression) {
  if (expression.type === 'reference') return expression.parts.join('.');
  if (expression.type === 'function') return `${expression.name}(${expression.args.map(expressionName).join(',')})`;
  return 'expression';
}

/** Maximum nesting depth for values compared or keyed during query evaluation. */
const MAX_VALUE_NESTING = 200;

/**
 * Structural equality for JSON-like values. Query parameters may carry cyclic
 * or extremely deep structures; those raise a GraphStoreError instead of
 * overflowing the stack.
 * @param {unknown} left @param {unknown} right @param {Set<object>} [seen] @param {number} [depth]
 * @returns {boolean}
 */
function jsonEqual(left, right, seen = new Set(), depth = 0) {
  if (depth > MAX_VALUE_NESTING) {
    throw new GraphStoreError(`Value exceeds maximum nesting depth of ${MAX_VALUE_NESTING}`);
  }
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (seen.has(left)) throw new GraphStoreError('Cannot compare cyclic values');
  seen.add(left);
  const equal = leftKeys.length === rightKeys.length && leftKeys.every((key) => Object.hasOwn(right, key)
    && jsonEqual(left[key], right[key], seen, depth + 1));
  seen.delete(left);
  return equal;
}

/** @param {any} pattern @param {Vertex} vertex */
function matchesVertex(pattern, vertex) {
  return pattern.labels.every((label) => vertex.labels.includes(label))
    && Object.entries(pattern.properties).every(([key, value]) => jsonEqual(vertex.properties[key], value));
}

/** @param {any} pattern @param {Edge} edge */
function matchesEdge(pattern, edge) {
  return (pattern.labels.length === 0 || pattern.labels.includes(edge.label))
    && Object.entries(pattern.properties).every(([key, value]) => jsonEqual(edge.properties[key], value));
}

/** @param {GraphStore} graph @param {any} path @param {Bindings} initial @param {Set<any>} initialUsed */
function matchPath(graph, path, initial, initialUsed) {
  const results = [];
  const first = path.nodes[0];
  const candidates = initial.has(first.variable)
    ? [initial.get(first.variable)]
    : (first.labels.length > 0 ? graph.verticesByLabel(first.labels[0]).map((id) => graph.getVertex(id)) : graph.getVertices());
  for (const vertex of candidates) {
    if (!matchesVertex(first, vertex)) continue;
    const bindings = new Map(initial);
    const wasBound = bindings.has(first.variable);
    bindings.set(first.variable, vertex);
    visitNode(0, bindings, new Set(initialUsed));
    if (!wasBound) bindings.delete(first.variable);
  }
  return results;

  /** @param {number} index @param {Bindings} bindings @param {Set<any>} usedEdges */
  function visitNode(index, bindings, usedEdges) {
    if (index === path.relationships.length) {
      results.push({ bindings: new Map(bindings), usedEdges: new Set(usedEdges) });
      return;
    }
    const relationship = path.relationships[index];
    const left = bindings.get(path.nodes[index].variable);
    let edges;
    if (bindings.has(relationship.variable)) {
      edges = [bindings.get(relationship.variable)];
    } else if (relationship.direction === 'out') edges = graph.outEdges(left.id);
    else if (relationship.direction === 'in') edges = graph.inEdges(left.id);
    else edges = graph.incidentEdges(left.id);
    for (const edge of edges) {
      if (usedEdges.has(edge.id) || !matchesEdge(relationship, edge)) continue;
      let rightId;
      if (relationship.direction === 'out') {
        if (edge.source !== left.id) continue;
        rightId = edge.target;
      } else if (relationship.direction === 'in') {
        if (edge.target !== left.id) continue;
        rightId = edge.source;
      } else if (edge.source === left.id) rightId = edge.target;
      else if (edge.target === left.id) rightId = edge.source;
      else continue;
      const rightPattern = path.nodes[index + 1];
      const alreadyRight = bindings.has(rightPattern.variable);
      const right = alreadyRight ? bindings.get(rightPattern.variable) : graph.getVertex(rightId);
      if (right === null || right.id !== rightId || !matchesVertex(rightPattern, right)) continue;
      const alreadyEdge = bindings.has(relationship.variable);
      if (alreadyEdge && edge.id !== bindings.get(relationship.variable).id) continue;
      bindings.set(relationship.variable, edge);
      bindings.set(rightPattern.variable, right);
      usedEdges.add(edge.id);
      visitNode(index + 1, bindings, usedEdges);
      usedEdges.delete(edge.id);
      if (!alreadyRight) bindings.delete(rightPattern.variable);
      if (!alreadyEdge) bindings.delete(relationship.variable);
    }
  }
}

/** @param {any} expression @param {Bindings} bindings @param {object} parameters @param {object} [scope] */
function evaluate(expression, bindings, parameters, scope = {}) {
  switch (expression.type) {
    case 'literal': return expression.value;
    case 'parameter':
      if (!Object.hasOwn(parameters, expression.name)) {
        throw new GraphStoreError(`Missing query parameter: $${expression.name}`);
      }
      return parameters[expression.name];
    case 'list': return expression.values.map((value) => evaluate(value, bindings, parameters, scope));
    case 'reference': {
      const [root, ...parts] = expression.parts;
      let value;
      if (bindings.has(root)) value = bindings.get(root);
      else if (Object.hasOwn(scope, root)) value = scope[root];
      else throw new GraphStoreError(`Unknown variable: ${root}`);
      for (const part of parts) {
        if (value === null || value === undefined) return undefined;
        if (value.properties !== undefined && Object.hasOwn(value.properties, part)) value = value.properties[part];
        else if (part === 'type' && value.label !== undefined) value = value.label;
        else value = value[part];
      }
      return value;
    }
    case 'unary': {
      const value = evaluate(expression.value, bindings, parameters, scope);
      if (expression.operator === 'NOT') return !value;
      if (expression.operator === 'IS NULL') return value === null || value === undefined;
      if (expression.operator === 'IS NOT NULL') return value !== null && value !== undefined;
      if (expression.operator === '-') return -value;
      return +value;
    }
    case 'binary': {
      if (expression.operator === 'AND') return Boolean(evaluate(expression.left, bindings, parameters, scope))
        && Boolean(evaluate(expression.right, bindings, parameters, scope));
      if (expression.operator === 'OR') return Boolean(evaluate(expression.left, bindings, parameters, scope))
        || Boolean(evaluate(expression.right, bindings, parameters, scope));
      const left = evaluate(expression.left, bindings, parameters, scope);
      const right = evaluate(expression.right, bindings, parameters, scope);
      switch (expression.operator) {
        case '=':
        case '==': return jsonEqual(left, right);
        case '!=':
        case '<>': return !jsonEqual(left, right);
        case '<': return left < right;
        case '<=': return left <= right;
        case '>': return left > right;
        case '>=': return left >= right;
        case '+': return left + right;
        case '-': return left - right;
        case '*': return left * right;
        case '/': return left / right;
        case '%': return left % right;
        case 'IN': return Array.isArray(right) && right.some((value) => jsonEqual(left, value));
        case 'CONTAINS': return typeof left === 'string' && typeof right === 'string' && left.includes(right);
        case 'STARTS WITH': return typeof left === 'string' && typeof right === 'string' && left.startsWith(right);
        case 'ENDS WITH': return typeof left === 'string' && typeof right === 'string' && left.endsWith(right);
        default: throw new GraphStoreError(`Unsupported operator: ${expression.operator}`);
      }
    }
    case 'function': {
      const args = expression.args.map((arg) => evaluate(arg, bindings, parameters, scope));
      const value = args[0];
      switch (expression.name) {
        case 'id':
          if (args.length !== 1 || value === null || value === undefined) throw new GraphStoreError('id expects a graph value');
          return value.id;
        case 'labels':
          if (args.length !== 1 || !Array.isArray(value?.labels)) throw new GraphStoreError('labels expects a vertex');
          return [...value.labels];
        case 'type':
          if (args.length !== 1 || typeof value?.label !== 'string') throw new GraphStoreError('type expects an edge');
          return value.label;
        case 'properties':
          if (args.length !== 1 || value?.properties === undefined) throw new GraphStoreError('properties expects a graph value');
          return JSON.parse(JSON.stringify(value.properties));
        case 'coalesce': return args.find((arg) => arg !== null && arg !== undefined) ?? null;
        case 'tolower':
        case 'lowercase':
          if (args.length !== 1) throw new GraphStoreError('toLower expects one argument');
          return value === null || value === undefined ? null : String(value).toLowerCase();
        case 'toupper':
        case 'uppercase':
          if (args.length !== 1) throw new GraphStoreError('toUpper expects one argument');
          return value === null || value === undefined ? null : String(value).toUpperCase();
        default: throw new GraphStoreError(`Unknown function: ${expression.name}`);
      }
    }
    default: throw new GraphStoreError(`Expression cannot be evaluated here: ${expression.type}`);
  }
}

/** @param {any} expression @returns {boolean} */
function containsAggregate(expression) {
  if (expression === null || expression === undefined || typeof expression !== 'object') return false;
  if (expression.type === 'function' && expression.name === 'count') return true;
  return Object.values(expression).some((value) => Array.isArray(value)
    ? value.some(containsAggregate) : containsAggregate(value));
}

/** @param {any} expression @param {Array<{ bindings: Bindings }>} states @param {object} parameters */
function evaluateAggregate(expression, states, parameters) {
  if (expression.type === 'function' && expression.name === 'count') {
    if (expression.args.length !== 1) throw new GraphStoreError('count expects exactly one argument');
    let values = expression.args[0].type === 'star' ? states.map(() => true)
      : states.map((state) => evaluate(expression.args[0], state.bindings, parameters));
    values = values.filter((value) => value !== null && value !== undefined);
    if (expression.distinct) {
      const seen = new Set(values.map((value) => stableKey(value)));
      values = [...seen];
    }
    return values.length;
  }
  if (expression.type === 'binary') {
    const clone = { ...expression };
    return evaluate({
      ...clone,
      left: aggregateLiteral(expression.left, states, parameters),
      right: aggregateLiteral(expression.right, states, parameters),
    }, new Map(), parameters);
  }
  throw new GraphStoreError('Only count aggregation is supported');
}

/** @param {any} expression @param {Array<{ bindings: Bindings }>} states @param {object} parameters */
function aggregateLiteral(expression, states, parameters) {
  if (containsAggregate(expression)) return { type: 'literal', value: evaluateAggregate(expression, states, parameters) };
  if (expression.type === 'binary') return {
    ...expression,
    left: aggregateLiteral(expression.left, states, parameters),
    right: aggregateLiteral(expression.right, states, parameters),
  };
  return expression;
}

/** @param {any} value @param {Set<object>} [seen] @param {number} [depth] @returns {any} */
function canonicalKeyValue(value, seen = new Set(), depth = 0) {
  if (depth > MAX_VALUE_NESTING) {
    throw new GraphStoreError(`Value exceeds maximum nesting depth of ${MAX_VALUE_NESTING}`);
  }
  if (value === undefined) return ['undefined'];
  if (value === null) return ['null'];
  if (typeof value === 'number' && Number.isNaN(value)) return ['number', 'NaN'];
  if (typeof value !== 'object') return [typeof value, String(value)];
  if (seen.has(value)) throw new GraphStoreError('Cannot key a cyclic value');
  seen.add(value);
  let result;
  if (Array.isArray(value)) result = ['array', value.map((item) => canonicalKeyValue(item, seen, depth + 1))];
  else {
    result = ['object', Object.fromEntries(Object.keys(value).sort()
      .map((key) => [key, canonicalKeyValue(value[key], seen, depth + 1)]))];
  }
  seen.delete(value);
  return result;
}

/** @param {any} value @returns {string} */
function stableKey(value) {
  return JSON.stringify(canonicalKeyValue(value));
}

/** @param {any} expression @param {Bindings} bindings @param {object} parameters @param {object} row */
function pageValue(expression, bindings, parameters, row) {
  const value = evaluate(expression, bindings, parameters, row);
  if (!Number.isSafeInteger(value) || value < 0) throw new SyntaxError('SKIP and LIMIT must be non-negative safe integers');
  return value;
}

/**
 * Parses one read-only Cypher-like MATCH query.
 * @param {string} query
 */
export function parsePatternQuery(query) {
  const ast = new Parser(query).parse();
  assertQueryDepth(ast);
  return ast;
}

/**
 * Executes a parsed or textual MATCH/WHERE/RETURN query.
 * @param {GraphStore} graph @param {string | object} query @param {object} [parameters]
 * @returns {Array<Record<string, any>>}
 */
export function executePattern(graph, query, parameters = {}) {
  if (graph === null || typeof graph !== 'object' || typeof graph.getVertices !== 'function') {
    throw new TypeError('graph must be a GraphStore');
  }
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
    throw new TypeError('query parameters must be an object');
  }
  const ast = typeof query === 'string' ? parsePatternQuery(query) : query;
  if (ast?.type !== 'match') throw new TypeError('query must be a MATCH query or its parsed AST');
  assertQueryDepth(ast);
  let states = [{ bindings: new Map(), usedEdges: new Set() }];
  for (const path of ast.patterns) {
    const next = [];
    for (const state of states) {
      for (const match of matchPath(graph, path, state.bindings, state.usedEdges)) next.push(match);
    }
    states = next;
    if (states.length === 0) break;
  }
  if (ast.where !== null) states = states.filter((state) => Boolean(evaluate(ast.where, state.bindings, parameters)));
  const aggregate = ast.returning.some((item) => item.type === 'expression' && containsAggregate(item.expression));
  if (ast.returning.some((item) => item.type === 'star') && aggregate) {
    throw new GraphStoreError('RETURN * cannot be combined with aggregation');
  }
  const contexts = [];
  if (aggregate) {
    const groups = new Map();
    for (const state of states) {
      const keyValues = ast.returning.filter((item) => !containsAggregate(item.expression))
        .map((item) => evaluate(item.expression, state.bindings, parameters));
      const key = stableKey(keyValues);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(state);
    }
    if (groups.size === 0) groups.set('empty', []);
    for (const group of groups.values()) {
      const row = {};
      for (const item of ast.returning) {
        setOwn(row, item.name, containsAggregate(item.expression)
          ? evaluateAggregate(item.expression, group, parameters)
          : group.length === 0 ? null : evaluate(item.expression, group[0].bindings, parameters));
      }
      contexts.push({ row, bindings: group[0]?.bindings ?? new Map() });
    }
  } else {
    for (const state of states) {
      const row = {};
      for (const item of ast.returning) {
        if (item.type === 'star') {
          for (const [name, value] of state.bindings) {
            if (!name.startsWith('\0')) setOwn(row, name, value);
          }
        } else setOwn(row, item.name, evaluate(item.expression, state.bindings, parameters));
      }
      contexts.push({ row, bindings: state.bindings });
    }
  }

  let selected = contexts;
  if (ast.distinct) {
    const unique = new Map();
    for (const context of selected) if (!unique.has(stableKey(context.row))) unique.set(stableKey(context.row), context);
    selected = [...unique.values()];
  }
  if (ast.orderBy.length > 0) {
    const decorated = selected.map((context, index) => ({
      context,
      index,
      keys: ast.orderBy.map((order) => evaluate(order.expression, context.bindings, parameters, context.row)),
    }));
    decorated.sort((left, right) => {
      for (let index = 0; index < ast.orderBy.length; index += 1) {
        const a = left.keys[index];
        const b = right.keys[index];
        let comparison = 0;
        if (a === b) comparison = 0;
        else if (a === null || a === undefined) comparison = -1;
        else if (b === null || b === undefined) comparison = 1;
        else if (a < b) comparison = -1;
        else if (a > b) comparison = 1;
        else comparison = stableKey(a) < stableKey(b) ? -1 : stableKey(a) > stableKey(b) ? 1 : 0;
        if (comparison !== 0) return ast.orderBy[index].descending ? -comparison : comparison;
      }
      return left.index - right.index;
    });
    selected = decorated.map(({ context }) => context);
  }
  const skip = ast.skip === null ? 0 : pageValue(ast.skip, new Map(), parameters, {});
  const limit = ast.limit === null ? Number.POSITIVE_INFINITY : pageValue(ast.limit, new Map(), parameters, {});
  return selected.slice(skip, limit === Number.POSITIVE_INFINITY ? undefined : skip + limit).map(({ row }) => row);
}

export class PatternQuery {
  /** @param {GraphStore} graph */
  constructor(graph) {
    if (graph === null || typeof graph !== 'object') throw new TypeError('graph must be a GraphStore');
    this.graph = graph;
  }

  /** @param {string | object} query @param {object} [parameters] */
  execute(query, parameters = {}) { return executePattern(this.graph, query, parameters); }
  match(query, parameters = {}) { return this.execute(query, parameters); }
  query(query, parameters = {}) { return this.execute(query, parameters); }
}

/** @param {string} query */
export function compilePattern(query) {
  const ast = parsePatternQuery(query);
  return (graph, parameters = {}) => executePattern(graph, ast, parameters);
}

export const matchPattern = executePattern;
export const patternQuery = executePattern;
export const queryGraph = executePattern;

export default executePattern;
