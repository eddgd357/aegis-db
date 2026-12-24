import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { GraphStore } from '../src/graph/graph-store.mjs';
import { pageRank } from '../src/graph/algorithms.mjs';
import {
  compilePattern,
  executePattern,
  parsePatternQuery,
} from '../src/graph/pattern-query.mjs';
import { RBAC, matchesKeyPattern } from '../src/security/rbac.mjs';

const FAST_SCRYPT = Object.freeze({ N: 512, r: 8, p: 1 });

/** @param {number} seed */
function randomSource(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

/** @param {number[]} values */
function median(values) {
  return [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

/** @param {string} query @param {number} seed */
function varyQuerySpacingAndCase(query, seed) {
  const random = randomSource(seed);
  const keywords = /^(?:MATCH|WHERE|RETURN|DISTINCT|ORDER|BY|SKIP|LIMIT|AND|OR|NOT|IN|CONTAINS|STARTS|ENDS|WITH|IS|NULL|AS|ASC|DESC)$/u;
  return query.split(/(\$?[A-Za-z_][A-Za-z0-9_]*|'(?:\\.|[^'])*')/gu).map((part) => {
    if (keywords.test(part)) {
      return [...part].map((character) => random() < 0.5 ? character.toLowerCase() : character.toUpperCase()).join('');
    }
    if (/^[A-Za-z0-9_.$]/u.test(part) || part.startsWith("'")) return part;
    return part.replace(/([(){}[\],:+*%])/gu, ' $1 ');
  }).join('');
}

/** @param {object} grant @param {string | undefined} key @param {string} permission */
function legacyGrantMatches(grant, key, permission) {
  if (grant.permission !== '*' && grant.permission !== permission) return false;
  if (key === undefined) return !grant.prefix && grant.keyPattern === '*';
  if (typeof key !== 'string') throw new TypeError('key must be a string');
  return grant.prefix ? key.startsWith(grant.keyPattern) : matchesKeyPattern(grant.keyPattern, key);
}

/** @param {RBAC} manager @param {string} username @param {string} permission @param {string | undefined} key */
function legacyAuthorize(manager, username, permission, key) {
  const user = manager._users.get(username);
  if (user === undefined || !user.enabled) return false;
  for (const grant of user.grants) {
    if (legacyGrantMatches(grant, key, permission)) return true;
  }
  for (const assignment of user.roles.values()) {
    const role = manager._roles.get(assignment.role);
    if (role === undefined) continue;
    for (const grant of role.grants) {
      if (!legacyGrantMatches(grant, key, permission)) continue;
      if (assignment.scopes === null) return true;
      if (assignment.scopes.some((scope) => legacyGrantMatches({ ...grant, ...scope }, key, permission))) return true;
    }
  }
  return false;
}

/** @param {GraphStore} graph @param {object} [options] */
function legacyPageRank(graph, options = {}) {
  const damping = options.dampingFactor ?? options.damping ?? 0.85;
  const tolerance = options.tolerance ?? 1e-10;
  const maxIterations = options.maxIterations ?? 100;
  const ids = graph.vertexIds();
  const count = ids.length;
  const ranks = new Map();
  if (count === 0) return ranks;
  const outgoing = new Map(ids.map((id) => [id, []]));
  for (const edge of graph.getEdges()) {
    outgoing.get(edge.source).push(edge.target);
    if (!edge.directed) outgoing.get(edge.target).push(edge.source);
  }
  for (const id of ids) ranks.set(id, 1 / count);
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    let dangling = 0;
    for (const id of ids) if (outgoing.get(id).length === 0) dangling += ranks.get(id);
    const base = (1 - damping) / count + damping * dangling / count;
    const next = new Map(ids.map((id) => [id, base]));
    for (const id of ids) {
      const targets = outgoing.get(id);
      if (targets.length === 0) continue;
      const contribution = damping * ranks.get(id) / targets.length;
      for (const target of targets) next.set(target, next.get(target) + contribution);
    }
    let delta = 0;
    for (const id of ids) delta += Math.abs(next.get(id) - ranks.get(id));
    for (const [id, rank] of next) ranks.set(id, rank);
    if (delta <= tolerance) break;
  }
  return ranks;
}

/** @param {number} roleCount @param {number} grantsPerRole */
async function scopedRBAC(roleCount = 8, grantsPerRole = 12) {
  const manager = new RBAC({ scrypt: FAST_SCRYPT });
  const roles = [];
  for (let role = 0; role < roleCount; role += 1) {
    const name = `role-${role}`;
    manager.createRole(name, Array.from({ length: grantsPerRole }, (_, grant) => ({
      permission: grant % 5 === 0 ? '*' : 'kv:read',
      keyPattern: grant % 3 === 0 ? '*' : `tenant/${role}/${grant}/*`,
    })));
    roles.push({ role: name, keyPrefixes: ['allowed/', `tenant/${role}/`] });
  }
  await manager.createUser('scoped-user', 'test password', roles, {
    permissions: [
      { permission: 'sql:query', keyPrefix: 'public/' },
      { permission: 'kv:write', keyPatterns: ['direct/*', 'shared/?'] },
    ],
  });
  return manager;
}

test('pattern lexer preserves ASTs and execution across token positions, Unicode, and malformed input', () => {
  const canonical = "MATCH (person:Person {name: '世界🙂', values: [true, false, null, -.25, 1.2e3], nested: {unicode: '\\u4e16\\u754c🙂'}})"
    + "-[friend:FRIEND|KNOWS {since: 2020}]->(other:Person) "
    + "WHERE person.score >= 10 AND NOT other.name IN ['a', 'b'] "
    + "RETURN DISTINCT person.name AS name, count(other) AS friends ORDER BY friends DESC SKIP $skip LIMIT 2";
  const expected = parsePatternQuery(canonical);
  for (let seed = 0; seed < 80; seed += 1) {
    assert.deepEqual(parsePatternQuery(varyQuerySpacingAndCase(canonical, seed)), expected, `variant ${seed}`);
  }

  const random = randomSource(0xc15);
  for (let round = 0; round < 120; round += 1) {
    const relationships = 1 + Math.floor(random() * 12);
    const path = Array.from({ length: relationships }, (_, index) => (
      `-[r${index}:E${index} {weight:${index + 0.125}}]->(n${index + 1}:N${index + 1})`
    )).join('');
    const query = `MATCH (n0:N0 {labels:['a','b'], parameter:${round}})${path} `
      + `WHERE n0.value + 2.5e2 * 3 <> -4 OR n0.text STARTS WITH 'x' `
      + `RETURN n0, r0, n${relationships}.value AS value`;
    assert.deepEqual(parsePatternQuery(varyQuerySpacingAndCase(query, 1000 + round)), parsePatternQuery(query));
  }

  const graph = new GraphStore();
  graph.addVertex('a', 'Person', { name: '世界🙂', score: 20 });
  graph.addVertex('b', 'Person', { name: 'b', score: 5 });
  graph.addEdge('ab', 'a', 'b', 'FRIEND', { since: 2020 });
  const executable = "MATCH (a:Person {name:'世界🙂'})-[r:FRIEND]->(b) WHERE a.name = $name RETURN a.name AS name, type(r) AS type";
  assert.deepEqual(executePattern(graph, executable, { name: '世界🙂' }), [{ name: '世界🙂', type: 'FRIEND' }]);
  assert.deepEqual(compilePattern(executable)(graph, { name: '世界🙂' }), [{ name: '世界🙂', type: 'FRIEND' }]);

  for (const [query, message] of [
    ['MATCH (n) RETURN $', 'Expected parameter name at 17'],
    ['MATCH (n) RETURN 1e999', 'Invalid number at 17'],
    ["MATCH (n) RETURN '\\u12x4'", 'Invalid Unicode escape at 18'],
    ["MATCH (n) RETURN '\\q'", 'Invalid string escape at 18'],
    ["MATCH (n) RETURN 'unterminated", 'Unterminated string at 17'],
    ['MATCH (n) RETURN @', 'Unexpected character "@" at 17'],
  ]) assert.throws(() => parsePatternQuery(query), new SyntaxError(message));
  assert.throws(() => parsePatternQuery(`MATCH (a)${'-[e]->(b)'.repeat(201)} RETURN a`), /pattern path length exceeds maximum/u);
});

test('scoped RBAC authorization matches the legacy grant intersection model', async () => {
  const manager = await scopedRBAC(12, 16);
  const random = randomSource(0xbac);
  const permissions = ['kv:read', 'kv:write', 'sql:query', 'admin:compact', '*'];
  const keys = [undefined, '', 'allowed/key', 'denied/key', 'tenant/0/0/key', 'tenant/11/15/key', 'direct/value', 'shared/x', 'public/item'];
  for (let round = 0; round < 600; round += 1) {
    const permission = permissions[Math.floor(random() * permissions.length)];
    const key = keys[Math.floor(random() * keys.length)];
    assert.equal(
      manager.authorize('scoped-user', permission, key),
      legacyAuthorize(manager, 'scoped-user', permission, key),
      `${permission} ${String(key)}`,
    );
  }
  assert.equal(manager.authorize('missing', 'kv:read', 'allowed/key'), false);
  manager.setUserEnabled('scoped-user', false);
  assert.equal(manager.authorize('scoped-user', 'kv:read', 'tenant/0/0/key'), false);
  manager.setUserEnabled('scoped-user', true);
  assert.throws(() => manager.authorize('scoped-user', 'kv:read', 42), TypeError);
  assert.throws(() => manager.deleteRole('role-0'), /Role is still assigned/u);
  assert.equal(manager.revokeRole('scoped-user', 'role-0'), true);
  assert.equal(manager.deleteRole('role-0'), true);
  assert.equal(manager.authorize('scoped-user', 'kv:read', 'tenant/0/0/key'), false);
});

test('PageRank buffer reuse preserves exact ranks, ordering, convergence, and graph ownership', () => {
  assert.deepEqual(pageRank(new GraphStore()), legacyPageRank(new GraphStore()));
  const random = randomSource(0x9a6e);
  for (let round = 0; round < 100; round += 1) {
    const graph = new GraphStore();
    const count = 2 + Math.floor(random() * 18);
    for (let id = 0; id < count; id += 1) graph.addVertex(id % 4 === 0 ? `v${id}` : id);
    for (let edge = 0; edge < count * 3; edge += 1) {
      if (random() < 0.2) continue;
      const source = Math.floor(random() * count);
      const target = Math.floor(random() * count);
      const from = source % 4 === 0 ? `v${source}` : source;
      const to = target % 4 === 0 ? `v${target}` : target;
      graph.addEdge(`e${edge}`, from, to, 'E', {}, { directed: random() >= 0.25 });
    }
    const before = graph.toJSON();
    for (const options of [
      { dampingFactor: 0, tolerance: Number.MIN_VALUE, maxIterations: 4 },
      { damping: 0.5, tolerance: Number.MIN_VALUE, maxIterations: 7 },
      { dampingFactor: 0.85, tolerance: 1e-10, maxIterations: 50 },
      { dampingFactor: 0.95, tolerance: 2, maxIterations: 50 },
    ]) assert.deepEqual(pageRank(graph, options), legacyPageRank(graph, options));
    assert.deepEqual(graph.toJSON(), before);
  }
});

test('Cycle 15 microbenchmarks measure token streams, scoped denials, and PageRank iterations', async (t) => {
  const path = Array.from({ length: 140 }, (_, index) => `-[r${index}:EDGE {index:${index}}]->(n${index + 1}:Node)`).join('');
  const query = `MATCH (n0:Node {values:[0,1,2,3,4,5,6,7,8,9]})${path} WHERE n0.value >= 1 RETURN n0, r0, n140`;
  const parseTimes = [];
  for (let round = 0; round < 7; round += 1) {
    const started = performance.now();
    for (let run = 0; run < 100; run += 1) assert.equal(parsePatternQuery(query).patterns[0].relationships.length, 140);
    parseTimes.push(performance.now() - started);
  }

  const manager = await scopedRBAC(12, 32);
  const allocatingTimes = [];
  const directTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    for (let run = 0; run < 1000; run += 1) assert.equal(legacyAuthorize(manager, 'scoped-user', 'kv:read', 'denied/key'), false);
    allocatingTimes.push(performance.now() - started);
    started = performance.now();
    for (let run = 0; run < 1000; run += 1) assert.equal(manager.authorize('scoped-user', 'kv:read', 'denied/key'), false);
    directTimes.push(performance.now() - started);
  }

  const graph = new GraphStore();
  for (let id = 0; id < 700; id += 1) graph.addVertex(id);
  for (let edge = 0; edge < 2100; edge += 1) graph.addEdge(`e${edge}`, edge % 500, (edge * 37 + 11) % 700, 'E');
  const options = { dampingFactor: 0.85, tolerance: Number.MIN_VALUE, maxIterations: 35 };
  const allocatingRankTimes = [];
  const reusableRankTimes = [];
  for (let round = 0; round < 7; round += 1) {
    let started = performance.now();
    legacyPageRank(graph, options);
    allocatingRankTimes.push(performance.now() - started);
    started = performance.now();
    pageRank(graph, options);
    reusableRankTimes.push(performance.now() - started);
  }

  t.diagnostic(`One hundred 140-relationship pattern parses: ${median(parseTimes).toFixed(3)} ms`);
  t.diagnostic(`One thousand scoped RBAC denials, merged grants / direct scopes: ${median(allocatingTimes).toFixed(3)} / ${median(directTimes).toFixed(3)} ms`);
  t.diagnostic(`Thirty-five PageRank iterations over 700 vertices and 2,100 edges, allocating / reusable buffers: ${median(allocatingRankTimes).toFixed(3)} / ${median(reusableRankTimes).toFixed(3)} ms`);
});
