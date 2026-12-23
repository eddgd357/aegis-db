import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PromQLSyntaxError,
  formatDuration,
  formatPromQL,
  lexPromQL,
  parseDuration,
  parsePromQL,
  tokenizePromQL,
} from '../src/query/promql-parser.mjs';

/** @param {string} query @param {number} index @returns {import('../src/query/promql-parser.mjs').Expression} */
function child(query, index) {
  return parsePromQL(query).args[index];
}

test('public APIs validate source and duration input types', () => {
  for (const invalid of [null, undefined, 42, {}]) {
    assert.throws(() => parsePromQL(invalid), TypeError);
    assert.throws(() => tokenizePromQL(invalid), TypeError);
    assert.throws(() => parseDuration(invalid), TypeError);
  }
  assert.deepEqual(lexPromQL('up'), tokenizePromQL('up'));
  assert.throws(() => formatPromQL(null), TypeError);
  assert.throws(() => formatDuration(-1), RangeError);
  assert.throws(() => formatDuration(1.5), RangeError);
});

test('lexer recognizes identifiers, matchers, keywords, punctuation, and comments', () => {
  const source = '# first line\nnode:requests_total{env!="dev", status=~"5..", path!~"/health"} offset 1h30m # tail\n';
  const tokens = tokenizePromQL(source);
  assert.deepEqual(tokens.slice(0, 20).map((token) => token.value), [
    'node:requests_total', '{', 'env', '!=', 'dev', ',', 'status', '=~', '5..', ',',
    'path', '!~', '/health', '}', 'offset', 5400000, '',
  ].slice(0, 17));
  assert.equal(tokens[0].type, 'IDENTIFIER');
  assert.equal(tokens[0].line, 2);
  assert.equal(tokens[0].col, 1);
  assert.equal(tokens[0].offset, 13);
  assert.equal(tokens[0].start.line, 2);
  assert.equal(tokens.at(-1).type, 'EOF');
  assert.equal(tokens.at(-1).line, 3);
  assert.equal(tokens.find((token) => token.value === 'offset').type, 'KEYWORD');
  assert.equal(tokens.find((token) => token.raw === '1h30m').type, 'DURATION');
});

test('lexer parses integer, float, scientific, hexadecimal, Inf, and NaN numbers', () => {
  const tokens = tokenizePromQL('0 42 3.14 .5 1. 1e3 2.5e-2 0x2a 0XFF Inf NaN');
  const numbers = tokens.filter((token) => token.type === 'NUMBER');
  assert.deepEqual(numbers.slice(0, 9).map((token) => token.value), [
    0, 42, 3.14, 0.5, 1, 1000, 0.025, 42, 255,
  ]);
  assert.equal(numbers[9].value, Infinity);
  assert.ok(Number.isNaN(numbers[10].value));
  assert.equal(numbers[9].raw, 'Inf');
  assert.equal(numbers[10].raw, 'NaN');
  assert.equal(parsePromQL('0x2a').value, 42);
  assert.equal(parsePromQL('Inf').value, Infinity);
  assert.ok(Number.isNaN(parsePromQL('NaN').value));
  assert.equal(parsePromQL('Infinity').type, 'VectorSelector');
});

test('lexer decodes quoted and raw strings with all escape families', () => {
  assert.equal(parsePromQL(String.raw`"line\n\t\"\\"`).value, 'line\n\t"\\');
  assert.equal(parsePromQL(String.raw`'single\''`).value, "single'");
  assert.equal(parsePromQL(String.raw`"\x41\101\u0042\U0001F600"`).value, 'AAB😀');
  assert.equal(parsePromQL(String.raw`"\a\b\f\r\v\0"`).value, '\x07\b\f\r\v\0');
  assert.equal(parsePromQL('`raw\\ntext\nnext line`').value, 'raw\\ntext\nnext line');
  assert.equal(parsePromQL('`windows\r\nline`').value, 'windows\r\nline');
  assert.equal(parsePromQL('"double quotes"').value, 'double quotes');
});

test('duration parser supports every unit and ordered compound durations', () => {
  const durations = new Map([
    ['0s', 0],
    ['15s', 15_000],
    ['250ms', 250],
    ['5m', 300_000],
    ['1h', 3_600_000],
    ['2d', 172_800_000],
    ['1w', 604_800_000],
    ['1y', 31_536_000_000],
    ['1h30m', 5_400_000],
    ['1m30s250ms', 90_250],
    ['1h60m', 7_200_000],
    ['1y2w3d4h5m6s7ms', 31_536_000_000 + 2 * 604_800_000 + 3 * 86_400_000 + 4 * 3_600_000 + 5 * 60_000 + 6_000 + 7],
  ]);
  for (const [duration, milliseconds] of durations) {
    assert.equal(parseDuration(duration), milliseconds, duration);
  }
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(5_400_000), '1h30m');
  assert.equal(formatDuration(90_250), '1m30s250ms');
  assert.equal(formatDuration(parseDuration('1h60m')), '2h');
});

test('invalid durations fail clearly during direct parsing and lexing', () => {
  const invalid = [
    '', '1', 'm', '1m30', '1m1h', '1h1h', '1ms1s', '1.5h', '1h30x', '-5m',
    '1e3', '1m_', '5m.5', '9007199254740991y',
  ];
  for (const duration of invalid) {
    assert.throws(() => parseDuration(duration), PromQLSyntaxError, duration);
  }
  for (const duration of ['1m30', '1m1h', '1h1h', '1ms1s', '1.5h', '1h30x', '1m_', '5m.5']) {
    assert.throws(() => tokenizePromQL(duration), PromQLSyntaxError, duration);
  }
});

test('instant selectors support names, bare matchers, all matcher types, and trailing commas', () => {
  const named = parsePromQL('http_requests_total{env="prod", status=~"5..", code!="500", path!~"/health.*",}');
  assert.equal(named.type, 'VectorSelector');
  assert.equal(named.name, 'http_requests_total');
  assert.deepEqual(named.matchers, [
    { label: 'env', operator: '=', value: 'prod' },
    { label: 'status', operator: '=~', value: '5..' },
    { label: 'code', operator: '!=', value: '500' },
    { label: 'path', operator: '!~', value: '/health.*' },
  ]);
  assert.equal(named.offset, null);
  assert.equal(named.at, null);

  const bare = parsePromQL('{__name__=~"node_.*"}');
  assert.equal(bare.name, null);
  assert.deepEqual(bare.matchers, [{ label: '__name__', operator: '=~', value: 'node_.*' }]);
  assert.equal(parsePromQL('node:cpu:seconds').name, 'node:cpu:seconds');
  assert.equal(parsePromQL('metric{}').matchers.length, 0);
  assert.deepEqual(parsePromQL('{on="x", by=~"y"}').matchers.map((matcher) => matcher.label), ['on', 'by']);
  assert.equal(parsePromQL('{env!=""}').type, 'VectorSelector');
});

test('range selectors retain their instant selector and millisecond range', () => {
  const ast = parsePromQL('metric{a="b"}[5m]');
  assert.equal(ast.type, 'MatrixSelector');
  assert.equal(ast.range, 300_000);
  assert.equal(ast.selector.type, 'VectorSelector');
  assert.equal(ast.selector.name, 'metric');
  assert.equal(ast.selector.matchers[0].value, 'b');
  assert.equal(parsePromQL('metric[1h30m]').range, 5_400_000);
});

test('subqueries support explicit and default steps on arbitrary expressions', () => {
  const ast = parsePromQL('rate(metric[1m])[30m:15s]');
  assert.equal(ast.type, 'SubqueryExpr');
  assert.equal(ast.range, 1_800_000);
  assert.equal(ast.step, 15_000);
  assert.equal(ast.expr.type, 'Call');
  assert.equal(ast.expr.args[0].type, 'MatrixSelector');

  const defaultStep = parsePromQL('sum(metric)[30m:]');
  assert.equal(defaultStep.type, 'SubqueryExpr');
  assert.equal(defaultStep.step, null);
  assert.equal(defaultStep.expr.type, 'AggregateExpr');

  const binary = parsePromQL('(a + b)[5m:1m]');
  assert.equal(binary.expr.type, 'ParenExpr');
  assert.equal(binary.expr.expr.type, 'BinaryExpr');
});

test('offset and @ modifiers work on vectors, ranges, and subqueries in either order', () => {
  const vector = parsePromQL('metric offset 5m @ 1700000000.5');
  assert.equal(vector.offset, 300_000);
  assert.equal(vector.at, 1700000000.5);

  const reversed = parsePromQL('metric @ end() offset -1h30m');
  assert.equal(reversed.at, 'end');
  assert.equal(reversed.offset, -5_400_000);
  assert.equal(parsePromQL('metric @ -0').at, 0);
  assert.equal(parsePromQL('metric offset -0s').offset, 0);

  const matrix = parsePromQL('metric[5m] @ start() offset +2m');
  assert.equal(matrix.selector.at, 'start');
  assert.equal(matrix.selector.offset, 120_000);

  const subquery = parsePromQL('rate(metric[1m])[30m:15s] @ 123 offset 1m');
  assert.equal(subquery.at, 123);
  assert.equal(subquery.offset, 60_000);
});

test('all required aggregation operators parse with grouping clauses', () => {
  for (const operator of ['sum', 'avg', 'count', 'min', 'max', 'stddev', 'stdvar']) {
    const ast = parsePromQL(`${operator}(metric)`);
    assert.equal(ast.type, 'AggregateExpr');
    assert.equal(ast.op, operator);
    assert.equal(ast.param, null);
    assert.equal(ast.expr.type, 'VectorSelector');
    assert.equal(ast.grouping, null);
    assert.equal(ast.without, false);
  }

  const by = parsePromQL('sum by (host, env) (metric)');
  assert.deepEqual(by.grouping, ['host', 'env']);
  assert.equal(by.without, false);
  const without = parsePromQL('avg without (instance) (metric)');
  assert.deepEqual(without.grouping, ['instance']);
  assert.equal(without.without, true);
  assert.deepEqual(parsePromQL('sum(metric) by (host, env)').grouping, ['host', 'env']);
  assert.deepEqual(parsePromQL('count by () (metric)').grouping, []);
  assert.deepEqual(parsePromQL('max without(on, instance)(metric)').grouping, ['on', 'instance']);
});

test('topk, bottomk, quantile, and count_values preserve parameter-first ordering', () => {
  for (const operator of ['topk', 'bottomk']) {
    const ast = parsePromQL(`${operator}(5, metric)`);
    assert.equal(ast.op, operator);
    assert.equal(ast.param.value, 5);
    assert.equal(ast.expr.name, 'metric');
  }
  const quantile = parsePromQL('quantile(0.9, sum(metric))');
  assert.equal(quantile.param.value, 0.9);
  assert.equal(quantile.expr.type, 'AggregateExpr');
  const countValues = parsePromQL('count_values("version", build_info)');
  assert.equal(countValues.param.value, 'version');
  assert.equal(countValues.expr.name, 'build_info');
});

test('function calls accept nested expressions and string arguments', () => {
  const histogram = parsePromQL('histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))');
  assert.equal(histogram.type, 'Call');
  assert.equal(histogram.name, 'histogram_quantile');
  assert.equal(histogram.args[0].value, 0.95);
  assert.equal(histogram.args[1].type, 'AggregateExpr');
  assert.equal(histogram.args[1].expr.name, 'rate');

  const replacement = parsePromQL('label_replace(up, "instance", "$1", "host", "(.*):.*")');
  assert.equal(replacement.args.length, 5);
  assert.deepEqual(replacement.args.slice(1).map((argument) => argument.value), [
    'instance', '$1', 'host', '(.*):.*',
  ]);
  assert.equal(child('avg_over_time(metric[5m])', 0).type, 'MatrixSelector');
  assert.equal(child('sum_over_time(metric[5m])', 0).type, 'MatrixSelector');
  assert.equal(parsePromQL('empty_call()').args.length, 0);
});

test('binary parsing implements every precedence level and right-associative power', () => {
  const ast = parsePromQL('a or b and c unless d == e + f * g ^ h ^ i');
  assert.equal(ast.op, 'or');
  assert.equal(ast.left.name, 'a');
  assert.equal(ast.right.op, 'unless');
  assert.equal(ast.right.left.op, 'and');
  assert.equal(ast.right.right.op, '==');
  assert.equal(ast.right.right.right.op, '+');
  assert.equal(ast.right.right.right.right.op, '*');
  assert.equal(ast.right.right.right.right.right.op, '^');
  assert.equal(ast.right.right.right.right.right.right.op, '^');

  const subtraction = parsePromQL('a - b - c');
  assert.equal(subtraction.left.op, '-');
  assert.equal(subtraction.right.name, 'c');
  const power = parsePromQL('a ^ b ^ c');
  assert.equal(power.left.name, 'a');
  assert.equal(power.right.op, '^');
});

test('unary expressions bind below power and above multiplication', () => {
  const negatedPower = parsePromQL('-2^2');
  assert.equal(negatedPower.type, 'UnaryExpr');
  assert.equal(negatedPower.expr.op, '^');

  const parenthesized = parsePromQL('(-2)^2');
  assert.equal(parenthesized.type, 'BinaryExpr');
  assert.equal(parenthesized.left.type, 'ParenExpr');

  const product = parsePromQL('-a * +b');
  assert.equal(product.op, '*');
  assert.equal(product.left.op, '-');
  assert.equal(product.right.op, '+');
  assert.equal(parsePromQL('2^-3').right.op, '-');
  assert.equal(parsePromQL('--metric').expr.op, '-');
});

test('binary expressions support on, ignoring, group_left, group_right, and bool', () => {
  const on = parsePromQL('a + on(host, env) b');
  assert.deepEqual(on.matching, { on: true, labels: ['host', 'env'], group: null, include: [] });
  assert.equal(on.bool, false);

  const left = parsePromQL('a * ignoring(instance) group_left(version) b');
  assert.deepEqual(left.matching, {
    on: false, labels: ['instance'], group: 'left', include: ['version'],
  });

  const right = parsePromQL('a / on(job) group_right() b');
  assert.deepEqual(right.matching, { on: true, labels: ['job'], group: 'right', include: [] });

  const bool = parsePromQL('a > bool on(host) b');
  assert.equal(bool.bool, true);
  assert.equal(bool.matching.on, true);
  assert.equal(parsePromQL('a >= on(host) bool b').bool, true);
  assert.equal(parsePromQL('a and on(job) b').matching.on, true);
});

test('comments and whitespace can appear throughout expressions', () => {
  const ast = parsePromQL(`# query
    sum by (host) ( # grouping
      rate(metric{env="prod"}[5m]) # window
    ) # done
  `);
  assert.equal(ast.type, 'AggregateExpr');
  assert.equal(ast.expr.name, 'rate');
  assert.equal(ast.expr.args[0].range, 300_000);
});

test('formatter emits canonical PromQL and preserves exact ASTs across round trips', () => {
  const queries = [
    'up',
    'metric{}',
    '{__name__=~"node_.*"}',
    'http_requests_total{env="prod",status=~"5..",code!="500",path!~"/health"}',
    '0x2a + 3.14e-2',
    'Inf',
    'NaN',
    '"quoted\\nstring"',
    '`raw\\string`',
    'metric[1h30m]',
    'rate(metric[1m])[30m:15s]',
    'sum(metric)[30m:]',
    '(a + b)[5m:1m]',
    'metric offset -5m @ 1700000000.5',
    'metric[5m] @ start() offset 2m',
    'sum by (host, env) (rate(metric[5m]))',
    'avg without(instance)(metric)',
    'sum(metric) by (host)',
    'topk(5, metric)',
    'bottomk(2, sum(metric))',
    'quantile(0.95, metric)',
    'count_values("version", build_info)',
    'label_replace(up, "instance", "$1", "host", "(.*):.*")',
    'a or b and c unless d == e + f * g ^ h ^ i',
    '-2^2',
    '(-2)^2',
    '2^-3',
    'a + on(host, env) b',
    'a * ignoring(instance) group_left(version) b',
    'a / on(job) group_right() b',
    'a > bool on(host) b',
    '(a - b) - c',
    'a - (b - c)',
    '(a ^ b) ^ c',
    'a ^ (b ^ c)',
    'histogram_quantile(0.95, sum by(le)(rate(http_request_duration_seconds_bucket[5m])))',
  ];
  for (const query of queries) {
    const ast = parsePromQL(query);
    const formatted = formatPromQL(ast);
    assert.deepEqual(parsePromQL(formatted), ast, `${query}\n=> ${formatted}`);
  }

  assert.equal(
    formatPromQL(parsePromQL('sum by(host,env)(rate(metric[5m]))')),
    'sum by (host, env)(rate(metric[5m]))',
  );
  assert.equal(formatPromQL(parsePromQL('{env="a\\nb"}')), '{env="a\\nb"}');
  assert.equal(formatPromQL(parsePromQL('metric offset 90s')), 'metric offset 1m30s');
});

test('syntax errors include line, column, offset, and a source snippet', () => {
  const source = 'metric\n  + $';
  let error;
  try {
    parsePromQL(source);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof PromQLSyntaxError);
  assert.equal(error.name, 'PromQLSyntaxError');
  assert.equal(error.line, 2);
  assert.equal(error.col, 5);
  assert.equal(error.offset, source.indexOf('$'));
  assert.deepEqual(error.position, { line: 2, col: 5, offset: source.indexOf('$') });
  assert.match(error.message, /Unexpected character "\$" at 2:5/);
  assert.match(error.message, /\+ \$/);
  assert.match(error.snippet, /\^/);

  let eofError;
  try {
    parsePromQL('sum(metric');
  } catch (caught) {
    eofError = caught;
  }
  assert.ok(eofError instanceof PromQLSyntaxError);
  assert.equal(eofError.line, 1);
  assert.equal(eofError.col, 11);
  assert.match(eofError.message, /end of input/);
});

test('malformed selectors, durations, modifiers, aggregations, and matching are rejected', () => {
  const invalidQueries = [
    '',
    '{}',
    '{env=""}',
    '{env=~""}',
    'metric{env="prod"',
    'metric{env=="prod"}',
    'metric{env="a",env="b"}',
    'metric{foo:bar="a"}',
    'metric{env=prod}',
    'metric[5m',
    'metric[0s]',
    'metric[]',
    '(metric)[5m]',
    'rate(metric[1m])[30m:15s',
    'metric offset 5',
    'metric offset 1m offset 2m',
    'metric @ now()',
    'metric @ 1 @ 2',
    'rate(metric[5m]) offset 1m',
    'sum()',
    'sum(a, b)',
    'topk(a)',
    'topk(a, b, c)',
    'quantile(0.9)',
    'count_values(1, metric)',
    'sum by (host, host) (metric)',
    'sum by (host) without (env) (metric)',
    'a + on(x) on(y) b',
    'a + group_left(x) b',
    'a > bool bool b',
    'a + bool b',
    'a and group_left(x) b',
    'a b',
    'a ** b',
    'foo(1,)',
    'metric @ Inf',
    'metric[1m][2m]',
  ];
  for (const query of invalidQueries) {
    assert.throws(() => parsePromQL(query), PromQLSyntaxError, query);
  }
});

test('invalid numbers and strings produce PromQLSyntaxError diagnostics', () => {
  const invalidQueries = [
    '0x', '0x1g', '1e', '1e+', '1abc', '1.5h', '1m30', '!',
    '"unterminated', "'unterminated", '`unterminated',
    '"newline\n"', String.raw`"\q"`, String.raw`"\x0"`, String.raw`"\uD800"`,
    String.raw`"\U00110000"`, String.raw`"\777"`, '@', '.',
  ];
  for (const query of invalidQueries) {
    assert.throws(() => parsePromQL(query), PromQLSyntaxError, query);
  }
});
