import test from 'node:test';
import assert from 'node:assert/strict';

import {
  Lexer,
  SqlLexer,
  SqlParser,
  SqlSyntaxError,
  astToSql,
  lex,
  parse,
  parseExpression,
} from '../src/query/sql-parser.mjs';

function identifier(name) {
  return { type: 'Identifier', name, quoted: false, quote: null };
}

function column(name) {
  return {
    type: 'ColumnRef',
    name: { type: 'QualifiedName', parts: name.split('.').map(identifier) },
  };
}

function number(value, raw = String(value)) {
  return { type: 'NumberLiteral', value, raw };
}

test('lexer recognizes case-insensitive keywords and all literal classes', () => {
  const tokens = lex("sElEcT TRUE, false, NULL, 'it''s', 42, 3.25, .5, 6., 1e3, 2.5E-2, ?, $12");
  assert.deepEqual(tokens.map((token) => token.type), [
    'keyword', 'boolean', 'punctuation', 'boolean', 'punctuation', 'null',
    'punctuation', 'string', 'punctuation', 'number', 'punctuation', 'number',
    'punctuation', 'number', 'punctuation', 'number', 'punctuation', 'number',
    'punctuation', 'number', 'punctuation', 'parameter', 'punctuation', 'parameter', 'eof',
  ]);
  assert.equal(tokens[0].value, 'SELECT');
  assert.equal(tokens[1].value, true);
  assert.equal(tokens[3].value, false);
  assert.equal(tokens[5].value, null);
  assert.equal(tokens[7].value, "it's");
  assert.deepEqual(tokens.filter((token) => token.type === 'number').map((token) => token.value), [
    42, 3.25, 0.5, 6, 1000, 0.025,
  ]);
  assert.deepEqual(tokens.filter((token) => token.type === 'parameter').map((token) => token.value), [null, 12]);
});

test('lexer supports quoted identifiers, escapes, operators, and punctuation', () => {
  const source = '"odd""name" `tick``name` plain_name = != <> < <= > >= + - * / % || ( ) , . ;';
  const tokens = new SqlLexer(source).tokenize();
  assert.equal(tokens[0].value, 'odd"name');
  assert.equal(tokens[0].quote, '"');
  assert.equal(tokens[1].value, 'tick`name');
  assert.equal(tokens[1].quote, '`');
  assert.equal(tokens[2].value, 'plain_name');
  assert.deepEqual(tokens.filter((token) => token.type === 'operator').map((token) => token.value), [
    '=', '!=', '<>', '<', '<=', '>', '>=', '+', '-', '*', '/', '%', '||',
  ]);
  assert.deepEqual(tokens.filter((token) => token.type === 'punctuation').map((token) => token.value), [
    '(', ')', ',', '.', ';',
  ]);
  assert.equal(Lexer, SqlLexer);
});

test('every token has exact start and end positions across comments and newlines', () => {
  const source = '-- lead\r\nSELECT a, /* two\nlines */ b\nFROM t;';
  const tokens = lex(source);
  const select = tokens[0];
  const a = tokens[1];
  const b = tokens[3];
  const from = tokens[4];
  assert.deepEqual(select.start, { line: 2, col: 1, offset: 9 });
  assert.deepEqual(a.start, { line: 2, col: 8, offset: source.indexOf('a,') });
  assert.deepEqual(b.start, { line: 3, col: 10, offset: source.indexOf('b\nFROM') });
  assert.deepEqual(from.start, { line: 4, col: 1, offset: source.indexOf('FROM') });
  for (const token of tokens) {
    assert.equal(token.line, token.start.line);
    assert.equal(token.col, token.start.col);
    assert.equal(token.offset, token.start.offset);
    assert.equal(token.raw, source.slice(token.start.offset, token.end.offset));
    assert.ok(token.end.offset >= token.start.offset);
    assert.ok(token.end.line >= token.start.line);
  }
  assert.equal(tokens.at(-1).type, 'eof');
  assert.equal(tokens.at(-1).offset, source.length);
});

test('comments and whitespace do not affect the parsed AST', () => {
  const clean = parse('SELECT a + b FROM t WHERE a > 0');
  const commented = parse(`/* heading */ SELECT a /* middle */ + -- addition\n b FROM t -- table\n WHERE a > 0 /* tail */;`);
  assert.deepEqual(commented, clean);
});

test('CREATE TABLE parses names, types, constraints, defaults, and semicolons', () => {
  const ast = parse(`CREATE TABLE IF NOT EXISTS app.users (
    id BIGINT PRIMARY KEY,
    name VARCHAR(80) NOT NULL DEFAULT 'anonymous',
    amount DECIMAL(10, 2) DEFAULT 0 NOT NULL,
    created TIMESTAMP WITH TIME ZONE
  );`);
  assert.equal(ast.type, 'CreateTable');
  assert.equal(ast.ifNotExists, true);
  assert.equal(ast.table.parts.map((part) => part.name).join('.'), 'app.users');
  assert.equal(ast.columns.length, 4);
  assert.deepEqual(ast.columns[0], {
    type: 'ColumnDefinition',
    name: identifier('id'),
    dataType: { type: 'DataType', name: 'BIGINT', args: [] },
    primaryKey: true,
    notNull: false,
    default: null,
  });
  assert.deepEqual(ast.columns[1].dataType, { type: 'DataType', name: 'VARCHAR', args: [80] });
  assert.equal(ast.columns[1].notNull, true);
  assert.equal(ast.columns[1].default.value, 'anonymous');
  assert.deepEqual(ast.columns[2].dataType.args, [10, 2]);
  assert.equal(ast.columns[2].notNull, true);
  assert.equal(ast.columns[3].dataType.name, 'TIMESTAMP WITH TIME ZONE');
});

test('DROP TABLE supports IF EXISTS and qualified names', () => {
  assert.deepEqual(parse('DROP TABLE IF EXISTS analytics.events'), {
    type: 'DropTable',
    table: { type: 'QualifiedName', parts: [identifier('analytics'), identifier('events')] },
    ifExists: true,
  });
  assert.equal(parse('DROP TABLE t').ifExists, false);
});

test('INSERT parses optional columns, multiple rows, expressions, and parameters', () => {
  const ast = parse("INSERT INTO metrics (ts, name, value) VALUES ($1, 'cpu', 1.5), (?, 'mem', -2)");
  assert.equal(ast.type, 'Insert');
  assert.deepEqual(ast.columns, [identifier('ts'), identifier('name'), identifier('value')]);
  assert.equal(ast.values.length, 2);
  assert.deepEqual(ast.values[0][0], { type: 'Parameter', index: 1 });
  assert.equal(ast.values[0][2].value, 1.5);
  assert.deepEqual(ast.values[1][0], { type: 'Parameter', index: null });
  assert.deepEqual(ast.values[1][2], {
    type: 'UnaryExpression', operator: '-', expression: number(2),
  });
  assert.deepEqual(parse('INSERT INTO t VALUES (1)').columns, []);
});

test('UPDATE and DELETE parse assignments and optional predicates', () => {
  const update = parse("UPDATE accounts SET balance = balance - 10, status = 'hold' WHERE id = $1");
  assert.equal(update.type, 'Update');
  assert.equal(update.assignments.length, 2);
  assert.equal(update.assignments[0].value.type, 'BinaryExpression');
  assert.equal(update.assignments[1].value.value, 'hold');
  assert.equal(update.where.operator, '=');
  assert.deepEqual(parse('UPDATE t SET a = 1').where, null);

  const remove = parse('DELETE FROM events WHERE ts < 100 AND acknowledged = TRUE');
  assert.equal(remove.type, 'Delete');
  assert.equal(remove.where.operator, 'AND');
  assert.equal(parse('DELETE FROM events').where, null);
});

test('EXPLAIN and EXPLAIN ANALYZE wrap every statement kind', () => {
  const select = parse('EXPLAIN ANALYZE SELECT * FROM t');
  assert.equal(select.type, 'Explain');
  assert.equal(select.analyze, true);
  assert.equal(select.statement.type, 'Select');
  assert.equal(parse('EXPLAIN DELETE FROM t').statement.type, 'Delete');
  assert.equal(parse('EXPLAIN UPDATE t SET a = 1').statement.type, 'Update');
  assert.equal(parse('EXPLAIN INSERT INTO t VALUES (1)').statement.type, 'Insert');
  assert.equal(parse('EXPLAIN DROP TABLE t').statement.type, 'DropTable');
  assert.equal(parse('EXPLAIN CREATE TABLE t (a INT)').statement.type, 'CreateTable');
});

test('SELECT parses DISTINCT, aliases, stars, and implicit aliases', () => {
  const ast = parse('SELECT DISTINCT *, t.*, value AS "Total", score adjusted FROM t');
  assert.equal(ast.distinct, true);
  assert.equal(ast.columns[0].expression.type, 'Star');
  assert.equal(ast.columns[1].expression.qualifier[0].name, 't');
  assert.equal(ast.columns[2].alias.name, 'Total');
  assert.equal(ast.columns[2].alias.quoted, true);
  assert.equal(ast.columns[3].alias.name, 'adjusted');
  assert.equal(ast.from.alias, null);
});

test('FROM supports table aliases, subqueries, and every JOIN variant', () => {
  const ast = parse(`SELECT * FROM base b
    INNER JOIN a ON a.id = b.id
    LEFT OUTER JOIN c USING (id, region)
    RIGHT JOIN d ON d.id = b.id
    FULL OUTER JOIN e ON e.id = b.id
    CROSS JOIN f`);
  assert.equal(ast.from.alias.name, 'b');
  assert.deepEqual(ast.joins.map((join) => join.joinType), ['INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS']);
  assert.equal(ast.joins[0].condition.type, 'BinaryExpression');
  assert.deepEqual(ast.joins[1].using, [identifier('id'), identifier('region')]);
  assert.equal(ast.joins[4].condition, null);

  const subquery = parse('SELECT x.n FROM (SELECT n FROM numbers) AS x JOIN t ON t.n = x.n');
  assert.equal(subquery.from.type, 'SubqueryRef');
  assert.equal(subquery.from.query.type, 'Select');
  assert.equal(subquery.from.alias.name, 'x');
  assert.equal(parse('SELECT * FROM a JOIN b ON a.id = b.id, c').joins.length, 2);
});

test('SELECT parses grouping, HAVING, ordering, NULLS, LIMIT, and OFFSET', () => {
  const ast = parse(`SELECT region, count(*) AS n FROM sales
    WHERE active = TRUE GROUP BY region HAVING count(*) > 2
    ORDER BY n DESC NULLS LAST, region ASC NULLS FIRST LIMIT $1 OFFSET ?`);
  assert.equal(ast.where.type, 'BinaryExpression');
  assert.equal(ast.groupBy.length, 1);
  assert.equal(ast.having.type, 'BinaryExpression');
  assert.deepEqual(ast.orderBy.map((term) => [term.direction, term.nulls]), [
    ['DESC', 'LAST'], ['ASC', 'FIRST'],
  ]);
  assert.deepEqual(ast.limit, { type: 'Parameter', index: 1 });
  assert.deepEqual(ast.offset, { type: 'Parameter', index: null });
});

test('WITH parses recursive and multiple common table expressions', () => {
  const ast = parse(`WITH RECURSIVE seed(n) AS (SELECT 1),
    walk(n) AS (SELECT n + 1 FROM walk WHERE n < 10)
    SELECT n FROM walk`);
  assert.equal(ast.with.recursive, true);
  assert.equal(ast.with.ctes.length, 2);
  assert.deepEqual(ast.with.ctes[0].columns, [identifier('n')]);
  assert.equal(ast.with.ctes[1].query.where.operator, '<');
  assert.equal(parse('WITH x AS (SELECT 1) SELECT * FROM x').with.recursive, false);
});

test('set operations preserve UNION ALL, INTERSECT, EXCEPT, and grouping', () => {
  const ast = parse('SELECT a FROM x UNION ALL SELECT b FROM y INTERSECT SELECT c FROM z EXCEPT SELECT d FROM q');
  assert.deepEqual(ast.setOperations.map((operation) => [operation.operator, operation.all]), [
    ['UNION', true], ['INTERSECT', false], ['EXCEPT', false],
  ]);
  const grouped = parse('(SELECT 1 UNION SELECT 2) EXCEPT (SELECT 2)');
  assert.equal(grouped.parenthesized, true);
  assert.equal(grouped.setOperations[1].query.parenthesized, true);
  assert.equal(parse('SELECT 1 UNION DISTINCT SELECT 2').setOperations[0].all, false);
});

test('boolean and arithmetic precedence builds the required tree', () => {
  const or = parseExpression('a OR b AND c');
  assert.equal(or.operator, 'OR');
  assert.equal(or.right.operator, 'AND');

  const not = parseExpression('NOT a = b');
  assert.equal(not.type, 'UnaryExpression');
  assert.equal(not.operator, 'NOT');
  assert.equal(not.expression.operator, '=');

  const arithmetic = parseExpression('a + b * -c');
  assert.equal(arithmetic.operator, '+');
  assert.equal(arithmetic.right.operator, '*');
  assert.equal(arithmetic.right.right.operator, '-');

  const parenthesized = parseExpression('(a + b) * c');
  assert.equal(parenthesized.operator, '*');
  assert.equal(parenthesized.left.operator, '+');

  const leftAssociative = parseExpression('a - b - c');
  assert.equal(leftAssociative.operator, '-');
  assert.equal(leftAssociative.left.operator, '-');
  assert.deepEqual(leftAssociative.right, column('c'));

  const concatenation = parseExpression('a || b + c');
  assert.equal(concatenation.operator, '+');
  assert.equal(concatenation.left.operator, '||');
});

test('IS NULL, IN, BETWEEN, and LIKE honor NOT and expression boundaries', () => {
  assert.equal(parseExpression('a IS NULL').type, 'IsNullExpression');
  assert.equal(parseExpression('a IS NOT NULL').negated, true);
  const inList = parseExpression('a NOT IN (1, 2, $3)');
  assert.equal(inList.type, 'InExpression');
  assert.equal(inList.negated, true);
  assert.equal(inList.values.length, 3);
  const inQuery = parseExpression('a IN (SELECT id FROM t)');
  assert.equal(inQuery.query.type, 'Select');
  const between = parseExpression('a NOT BETWEEN 1 + 2 AND 3 * 4 AND b');
  assert.equal(between.operator, 'AND');
  assert.equal(between.left.type, 'BetweenExpression');
  assert.equal(between.left.lower.operator, '+');
  assert.equal(between.left.upper.operator, '*');
  assert.equal(between.left.negated, true);
  const like = parseExpression("name NOT LIKE 'a%' ESCAPE '!'");
  assert.equal(like.type, 'LikeExpression');
  assert.equal(like.negated, true);
  assert.equal(like.escape.value, '!');
});

test('CASE supports searched and simple forms with optional ELSE', () => {
  const searched = parseExpression("CASE WHEN score >= 90 THEN 'A' WHEN score >= 80 THEN 'B' ELSE 'C' END");
  assert.equal(searched.type, 'CaseExpression');
  assert.equal(searched.operand, null);
  assert.equal(searched.whenClauses.length, 2);
  assert.equal(searched.else.value, 'C');
  const simple = parseExpression("CASE status WHEN 'new' THEN 1 WHEN 'old' THEN 2 END");
  assert.deepEqual(simple.operand, column('status'));
  assert.equal(simple.else, null);
});

test('CAST, scalar subqueries, EXISTS, and correlated references parse', () => {
  const cast = parseExpression('CAST(amount + 1 AS DECIMAL(12, 2))');
  assert.equal(cast.type, 'CastExpression');
  assert.equal(cast.expression.operator, '+');
  assert.deepEqual(cast.dataType.args, [12, 2]);
  const scalar = parseExpression('(SELECT max(total) FROM orders o WHERE o.user_id = u.id)');
  assert.equal(scalar.type, 'ScalarSubquery');
  assert.equal(scalar.query.where.right.name.parts.map((part) => part.name).join('.'), 'u.id');
  const exists = parseExpression('NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)');
  assert.equal(exists.type, 'UnaryExpression');
  assert.equal(exists.expression.type, 'ExistsExpression');
});

test('function calls support DISTINCT, stars, scalar arguments, and parameters', () => {
  const count = parseExpression('count(*)');
  assert.deepEqual([count.star, count.distinct, count.over], [true, false, null]);
  const distinct = parseExpression('count(DISTINCT user_id)');
  assert.equal(distinct.distinct, true);
  assert.deepEqual(distinct.args, [column('user_id')]);
  const scalar = parseExpression('coalesce(value, ?, $2, 0)');
  assert.equal(scalar.args.length, 4);
  assert.deepEqual(scalar.args[1], { type: 'Parameter', index: null });
});

test('window functions parse partitioning, ordering, frames, and exclusions', () => {
  const rank = parseExpression('row_number() OVER ()');
  assert.equal(rank.over.type, 'WindowSpec');
  assert.equal(rank.over.partitionBy.length, 0);

  const sum = parseExpression(`sum(value) OVER (
    PARTITION BY account, region ORDER BY ts DESC NULLS LAST
    ROWS BETWEEN 2 PRECEDING AND CURRENT ROW EXCLUDE NO OTHERS
  )`);
  assert.equal(sum.over.partitionBy.length, 2);
  assert.equal(sum.over.orderBy[0].direction, 'DESC');
  assert.equal(sum.over.frame.unit, 'ROWS');
  assert.equal(sum.over.frame.start.kind, 'PRECEDING');
  assert.equal(sum.over.frame.start.value.value, 2);
  assert.equal(sum.over.frame.end.kind, 'CURRENT ROW');
  assert.equal(sum.over.frame.exclusion, 'NO OTHERS');

  const range = parseExpression('avg(value) OVER (ORDER BY ts RANGE BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)');
  assert.equal(range.over.frame.unit, 'RANGE');
  assert.equal(range.over.frame.start.kind, 'UNBOUNDED PRECEDING');
  assert.equal(range.over.frame.end.kind, 'UNBOUNDED FOLLOWING');
  const groups = parseExpression('avg(value) OVER (GROUPS CURRENT ROW EXCLUDE TIES)');
  assert.equal(groups.over.frame.between, false);
  assert.equal(groups.over.frame.exclusion, 'TIES');
  assert.equal(parseExpression('sum(x) OVER win').over.name, 'win');
});

test('parseExpression and SqlParser expose direct expression entry points', () => {
  assert.deepEqual(new SqlParser('a + 1').parseExpressionEntry(), parseExpression('a + 1'));
  assert.equal(astToSql(parseExpression('a + 1')), 'a + 1');
});

test('formatter preserves literal spelling, quoted names, and escaping', () => {
  const ast = parse('SELECT `a``b`, "c""d", \'it\'\'s\', 01.50e+02 FROM `odd``table`');
  const sql = astToSql(ast);
  assert.equal(sql, 'SELECT `a``b`, "c""d", \'it\'\'s\', 01.50e+02 FROM `odd``table`');
  assert.deepEqual(parse(sql), ast);
});

test('formatter adds parentheses required to retain the exact expression AST', () => {
  const expressions = [
    '(a OR b) AND c',
    'a OR (b OR c)',
    'NOT (a AND b)',
    '-(-a)',
    '(a + b) * c',
    'a - (b - c)',
    '(a = b) IS NULL',
    '(a || b) + c',
  ];
  for (const source of expressions) {
    const ast = parseExpression(source);
    assert.deepEqual(parseExpression(astToSql(ast)), ast, source);
  }
});

test('syntax errors include precise line, column, offset, source snippet, and caret', () => {
  const source = 'SELECT a,\n  FROM t';
  assert.throws(() => parse(source), (error) => {
    assert.ok(error instanceof SqlSyntaxError);
    assert.ok(error instanceof SyntaxError);
    assert.equal(error.line, 2);
    assert.equal(error.col, 3);
    assert.equal(error.column, 3);
    assert.equal(error.offset, source.indexOf('FROM'));
    assert.match(error.message, /line 2, column 3/);
    assert.match(error.message, /Expected an expression/);
    assert.equal(error.snippet, '2 |   FROM t\n  |   ^');
    assert.match(error.message, /2 \|   FROM t\n  \|   \^/);
    return true;
  });
});

test('lexer rejects malformed or unterminated input with useful positions', () => {
  const cases = [
    ["SELECT 'unterminated", 1, 8, /Unterminated string literal/],
    ['SELECT "unterminated', 1, 8, /Unterminated quoted identifier/],
    ['SELECT /* missing\nend', 1, 8, /Unterminated block comment/],
    ['SELECT 1e+', 1, 11, /numeric exponent/],
    ['SELECT @', 1, 8, /Unexpected character/],
    ['SELECT $0', 1, 8, /Invalid numbered parameter/],
    ['SELECT 12abc', 1, 10, /Invalid numeric literal/],
  ];
  for (const [source, line, col, message] of cases) {
    assert.throws(() => lex(source), (error) => {
      assert.ok(error instanceof SqlSyntaxError);
      assert.equal(error.line, line);
      assert.equal(error.col, col);
      assert.match(error.message, message);
      assert.match(error.message, /\^/);
      return true;
    }, source);
  }
});

test('parser rejects incomplete statements and invalid grammar cleanly', () => {
  const cases = [
    '',
    'SELECT',
    'SELECT 1 2 3',
    'SELECT 1; SELECT 2',
    'CREATE TABLE t (id)',
    'CREATE TABLE t ()',
    'INSERT INTO t VALUES ()',
    'UPDATE t SET a WHERE b = 1',
    'DELETE t',
    'SELECT * FROM a JOIN b',
    'SELECT CASE WHEN a THEN b FROM t',
    'SELECT CAST(a AS) FROM t',
    'SELECT sum(x) OVER (ROWS 1)',
    'SELECT 1 ORDER BY a NULLS MIDDLE',
    'SELECT 1 OFFSET 2',
    'WITH x AS () SELECT 1',
  ];
  for (const source of cases) {
    assert.throws(() => parse(source), SqlSyntaxError, source);
  }
});

const roundtripQueries = [
  'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL)',
  "CREATE TABLE IF NOT EXISTS inventory (sku VARCHAR(32) PRIMARY KEY, quantity INTEGER DEFAULT 0 NOT NULL, price DECIMAL(8, 2) DEFAULT 1.25)",
  'CREATE TABLE timestamps (at TIMESTAMP WITH TIME ZONE, duration DOUBLE PRECISION, label CHARACTER VARYING(20))',
  'DROP TABLE users',
  'DROP TABLE IF EXISTS archive.events',
  "INSERT INTO users VALUES (1, 'Ada', TRUE), (2, 'Grace', FALSE)",
  'INSERT INTO metrics (ts, value) VALUES ($1, ?), ($2, 1.2e-3)',
  "UPDATE users SET name = 'Ada Lovelace', score = score + 10 WHERE id = $1",
  'UPDATE t SET a = -a * 2, b = coalesce(b, 0)',
  'DELETE FROM users WHERE id IN (1, 2, 3)',
  'DELETE FROM sessions WHERE expires_at < 1000 AND revoked = FALSE',
  'EXPLAIN SELECT * FROM users',
  'EXPLAIN ANALYZE UPDATE users SET active = TRUE WHERE id = 1',
  'EXPLAIN ANALYZE WITH x AS (SELECT 1 AS n) SELECT n FROM x',
  "SELECT 1, 2.5, .25, 1e6, 'text', TRUE, FALSE, NULL, ?, $7",
  'SELECT DISTINCT id, name AS display_name FROM users',
  'SELECT *, u.*, u.id id_alias FROM users AS u',
  'SELECT `odd``name`, "quoted""name" FROM `odd``table`',
  'SELECT * FROM users u INNER JOIN orders o ON u.id = o.user_id',
  'SELECT * FROM users u LEFT OUTER JOIN orders o USING (id)',
  'SELECT * FROM a RIGHT JOIN b ON a.id = b.id FULL OUTER JOIN c ON c.id = a.id CROSS JOIN d',
  'SELECT n FROM (SELECT n FROM numbers WHERE n > 0) AS positive WHERE n < 100',
  'SELECT region, sum(amount) total FROM sales GROUP BY region HAVING sum(amount) > 100',
  'SELECT * FROM events ORDER BY ts DESC NULLS LAST, id ASC NULLS FIRST LIMIT 50 OFFSET 100',
  'SELECT id FROM a UNION SELECT id FROM b',
  'SELECT id FROM a UNION ALL SELECT id FROM b INTERSECT SELECT id FROM c EXCEPT SELECT id FROM d',
  '(SELECT 1 UNION SELECT 2) EXCEPT (SELECT 2)',
  'WITH active_users AS (SELECT id FROM users WHERE active = TRUE) SELECT * FROM active_users',
  'WITH RECURSIVE walk(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM walk WHERE n < 20) SELECT n FROM walk',
  'WITH a AS (SELECT 1 AS n), b AS (SELECT n + 1 AS n FROM a) SELECT * FROM b',
  'SELECT u.name, (SELECT max(o.total) FROM orders o WHERE o.user_id = u.id) AS largest FROM users u',
  'SELECT name FROM users u WHERE EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)',
  'SELECT name FROM users u WHERE NOT EXISTS (SELECT 1 FROM bans b WHERE b.user_id = u.id)',
  'SELECT * FROM users WHERE id IN (SELECT user_id FROM admins)',
  "SELECT CASE WHEN score >= 90 THEN 'A' WHEN score >= 80 THEN 'B' ELSE 'C' END AS grade FROM scores",
  "SELECT CASE status WHEN 'new' THEN 1 WHEN 'closed' THEN 2 ELSE 0 END FROM tickets",
  'SELECT CAST(amount * 100 AS BIGINT), CAST($1 AS VARCHAR(20)) FROM payments',
  'SELECT row_number() OVER () FROM users',
  'SELECT sum(value) OVER (PARTITION BY account ORDER BY ts ROWS UNBOUNDED PRECEDING) FROM metrics',
  'SELECT avg(value) OVER (PARTITION BY region ORDER BY ts RANGE BETWEEN 2 PRECEDING AND CURRENT ROW) FROM metrics',
  'SELECT dense_rank() OVER (ORDER BY score DESC NULLS LAST), count(DISTINCT user_id) FROM scores',
  'SELECT sum(value) OVER (GROUPS BETWEEN CURRENT ROW AND 2 FOLLOWING EXCLUDE TIES) FROM metrics',
  "SELECT * FROM users WHERE deleted_at IS NULL AND name NOT LIKE 'test%' ESCAPE '!'",
  'SELECT * FROM numbers WHERE n NOT BETWEEN 10 AND 20 OR n IN (1, 2, 3)',
  'SELECT a OR b AND NOT c = d + e * -f FROM flags',
  'SELECT (a + b) * c, a - (b - c), a || b || c FROM expressions',
  '-- heading\nSELECT a /* inline */ + b FROM t -- trailing\nWHERE a > 0',
  'WITH RECURSIVE cte(n, total) AS (SELECT 1, 1 UNION ALL SELECT n + 1, total * (n + 1) FROM cte WHERE n < 8) SELECT n, total, sum(total) OVER (ORDER BY n ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running FROM cte ORDER BY n DESC LIMIT 5 OFFSET 1',
  'SELECT DISTINCT u.id, coalesce(o.total, 0) AS total FROM users u LEFT JOIN (SELECT * FROM orders WHERE created_at > $1) o ON u.id = o.user_id WHERE u.id NOT IN (SELECT user_id FROM bans) ORDER BY total DESC NULLS LAST LIMIT ?',
];

test('parse → format → parse preserves deep AST equality for 40+ complex queries', async (t) => {
  assert.ok(roundtripQueries.length >= 40);
  for (const [index, query] of roundtripQueries.entries()) {
    await t.test(`roundtrip ${String(index + 1).padStart(2, '0')}`, () => {
      const ast = parse(query);
      const formatted = astToSql(ast);
      const reparsed = parse(formatted);
      assert.deepEqual(reparsed, ast, `formatted SQL: ${formatted}`);
      assert.equal(astToSql(reparsed), formatted);
    });
  }
});
