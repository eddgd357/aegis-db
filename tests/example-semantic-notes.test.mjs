import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  NotesService,
  NotesServiceError,
  embedText,
} from '../examples/semantic-notes/notes-service.mjs';
import {
  NotesServer,
  createNotesServer,
  startNotesServer,
} from '../examples/semantic-notes/server.mjs';
import { cosineDistance } from '../src/vector/distance.mjs';

/** @param {import('node:test').TestContext} t @param {string} [prefix] */
async function temporaryDirectory(t, prefix = 'aegis-semantic-notes-') {
  const directory = await fs.mkdtemp(join(tmpdir(), prefix));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

/** @param {import('node:test').TestContext} t @param {object} [options] */
async function serviceFixture(t, options = {}) {
  const directory = await temporaryDirectory(t);
  const services = new Set();
  t.after(async () => {
    for (const service of services) await service.close();
  });
  return {
    directory,
    async open(extra = {}) {
      const service = await NotesService.open(directory, {
        syncOnWrite: false,
        ...options,
        ...extra,
      });
      services.add(service);
      return service;
    },
  };
}

/** @param {string} base @param {string} method @param {string} path @param {unknown} [body] */
async function request(base, method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  const isJSON = response.headers.get('content-type')?.includes('application/json');
  return {
    status: response.status,
    headers: response.headers,
    body: text.length === 0 ? null : isJSON ? JSON.parse(text) : text,
  };
}

test('local embeddings are deterministic, normalized, bounded, and similarity-preserving', () => {
  const first = embedText('  DATABASE   performance  ', { dimension: 128 });
  const same = embedText('database performance', { dimensions: 128 });
  assert.ok(first instanceof Float32Array);
  assert.equal(first.length, 128);
  assert.deepEqual(first, same);
  const magnitude = Math.sqrt(first.reduce((sum, value) => sum + value * value, 0));
  assert.ok(Math.abs(magnitude - 1) < 1e-6);
  assert.ok(first.every(Number.isFinite));

  const related = embedText('database performance tuning', { dimension: 128 });
  const unrelated = embedText('weekend gardening supplies', { dimension: 128 });
  assert.ok(cosineDistance(first, related) < cosineDistance(first, unrelated));
  assert.equal(embedText('', { dimension: 32 }).every((value) => value === 0), true);
  assert.deepEqual(embedText('ＮＦＫＣ text'), embedText('nfkc text'));
  assert.throws(() => embedText('x', { dimension: 0 }), /positive safe integer/u);
  assert.throws(() => embedText('x', { dimension: 5000 }), /cannot exceed/u);
  assert.throws(() => embedText('x', { ngramMin: 5, ngramMax: 2 }), /ngram sizes/u);
});

test('note CRUD validates input, updates both indexes, and returns defensive copies', async (t) => {
  let now = 1_000;
  const fixture = await serviceFixture(t, { now: () => now });
  const service = await fixture.open();
  const created = await service.createNote({
    id: 'architecture',
    title: 'Aegis architecture',
    content: 'WAL, LSM storage, BM25, and HNSW.',
    tags: ['database', 'search'],
  });
  assert.equal(created.revision, 1);
  assert.equal(created.createdAt, 1_000);
  assert.equal(created.updatedAt, 1_000);
  assert.deepEqual(created.tags, ['database', 'search']);

  created.tags.push('caller-change');
  assert.deepEqual((await service.getNote('architecture')).tags, ['database', 'search']);
  const generated = await service.createNote({ title: 'Generated ID', body: 'A body alias.' });
  assert.match(generated.id, /^[0-9a-f-]{36}$/u);
  assert.equal(generated.content, 'A body alias.');
  assert.equal(await service.getNote('missing'), null);
  const secondId = [created.id, generated.id].sort()[1];
  assert.deepEqual((await service.listNotes({ offset: 1, limit: 1 })).map((note) => note.id), [secondId]);

  now = 2_000;
  const updated = await service.updateNote('architecture', {
    title: 'Hybrid retrieval architecture',
    content: 'Reciprocal rank fusion combines keyword and vector candidates.',
    tags: ['hybrid', 'rrf'],
  });
  assert.equal(updated.revision, 2);
  assert.equal(updated.createdAt, 1_000);
  assert.equal(updated.updatedAt, 2_000);
  assert.equal((await service.searchNotes('WAL', { mode: 'keyword' })).results.length, 0);
  assert.equal((await service.searchNotes('reciprocal', { mode: 'keyword' })).results[0].note.id, 'architecture');
  await assert.rejects(service.updateNote('missing', { title: 'Missing' }), (error) => {
    assert.equal(error.code, 'NOTE_NOT_FOUND');
    assert.equal(error.status, 404);
    return true;
  });
  await assert.rejects(service.createNote({ id: 'architecture', title: 'Duplicate' }), /already exists/u);

  assert.equal(await service.deleteNote('architecture'), true);
  assert.equal(await service.deleteNote('architecture'), false);
  assert.equal(await service.getNote('architecture'), null);
  assert.equal((await service.searchNotes('reciprocal', { mode: 'hybrid' })).results
    .some((entry) => entry.id === 'architecture'), false);

  await assert.rejects(service.createNote({ title: '' }), /non-empty string/u);
  await assert.rejects(service.createNote({ title: 'Bad tags', tags: ['same', 'same'] }), /unique/u);
  await assert.rejects(service.updateNote(generated.id, {}), /must include/u);
  await assert.rejects(service.listNotes({ limit: 101 }), /between 0 and 100/u);
  await assert.rejects(service.searchNotes('   '), /non-empty string/u);

  await service.close();
  await service.close();
  assert.equal(service.closed, true);
  await assert.rejects(service.createNote({ title: 'Closed' }), (error) => {
    assert.ok(error instanceof NotesServiceError);
    assert.equal(error.code, 'SERVICE_CLOSED');
    return true;
  });
  await assert.rejects(service.getNote(generated.id), /closed/u);
});

test('concurrent creation is serialized without losing notes or allowing duplicate IDs', async (t) => {
  const fixture = await serviceFixture(t);
  const service = await fixture.open();
  await Promise.all(Array.from({ length: 20 }, (_, index) => service.createNote({
    id: `note-${String(index).padStart(2, '0')}`,
    title: `Concurrent note ${index}`,
    content: 'Concurrent mutation queue',
  })));
  assert.equal((await service.stats()).notes, 20);
  const duplicates = await Promise.allSettled([
    service.createNote({ id: 'note-01', title: 'First duplicate' }),
    service.createNote({ id: 'note-01', title: 'Second duplicate' }),
  ]);
  assert.ok(duplicates.every((result) => result.status === 'rejected'));
  assert.equal((await service.getNote('note-01')).title, 'Concurrent note 1');
});

test('hybrid RRF improves mixed-query ranking and recall over either single signal', async (t) => {
  const fixture = await serviceFixture(t);
  const service = await fixture.open();
  await service.createNote({
    id: 'keyword-leader',
    title: 'Zzzalpha zzzalpha zzzalpha',
    content: 'Unrelated cache deployment checklist and archive retention. '.repeat(20),
  });
  await service.createNote({
    id: 'vector-leader',
    title: 'Speed speed speed database tuning',
    content: 'Measure slow queries, reduce latency, and improve throughput.',
  });
  await service.createNote({
    id: 'hybrid-target',
    title: 'Zzzalpha speed guide',
    content: 'Database checklist for measuring and tuning slow queries. '.repeat(8),
  });
  await service.createNote({ id: 'gardening', title: 'Garden journal', content: 'Tomatoes and compost.' });
  await service.createNote({ id: 'cooking', title: 'Cooking journal', content: 'Rice and lentils.' });

  const query = 'zzzalpha speediness';
  const hybrid = await service.searchNotes(query, { mode: 'hybrid', limit: 3, candidateLimit: 2 });
  const keyword = await service.searchNotes(query, { mode: 'keyword', limit: 3, candidateLimit: 2 });
  const vector = await service.searchNotes(query, { mode: 'vector', limit: 3, candidateLimit: 2 });
  const hybridIds = hybrid.results.map((entry) => entry.id);
  const keywordIds = keyword.results.map((entry) => entry.id);
  const vectorIds = vector.results.map((entry) => entry.id);

  assert.equal(hybridIds[0], 'hybrid-target');
  assert.equal(keywordIds[0], 'keyword-leader');
  assert.equal(vectorIds[0], 'vector-leader');
  assert.ok(hybridIds.includes('keyword-leader'));
  assert.ok(hybridIds.includes('vector-leader'));
  assert.ok(!keywordIds.includes('vector-leader'));
  assert.ok(!vectorIds.includes('keyword-leader'));
  assert.ok(hybridIds.filter((id) => ['keyword-leader', 'vector-leader', 'hybrid-target'].includes(id)).length
    > keywordIds.filter((id) => ['keyword-leader', 'vector-leader', 'hybrid-target'].includes(id)).length);
  assert.ok(hybridIds.filter((id) => ['keyword-leader', 'vector-leader', 'hybrid-target'].includes(id)).length
    > vectorIds.filter((id) => ['keyword-leader', 'vector-leader', 'hybrid-target'].includes(id)).length);
  assert.ok(hybrid.results[0].textRank !== null);
  assert.ok(hybrid.results[0].vectorRank !== null);
  assert.equal(hybrid.results[0].rrfScore, hybrid.results[0].score);
  assert.equal(keyword.explain.candidateCounts.vector, 0);
  assert.equal(vector.explain.candidateCounts.bm25, 0);
});

test('reopen restores CRUD state and rebuilds keyword and vector indexes without snapshots', async (t) => {
  let now = 10;
  const fixture = await serviceFixture(t, { now: () => now });
  let service = await fixture.open();
  await service.createNote({
    id: 'persistent', title: 'Persistent note', content: 'Original body', tags: ['saved'],
  });
  await service.createNote({ id: 'deleted', title: 'Delete me', content: 'Obsolete' });
  now = 20;
  await service.updateNote('persistent', { content: 'Updated durable body', tags: ['saved', 'updated'] });
  await service.deleteNote('deleted');
  await service.flush();
  await fs.access(join(fixture.directory, 'search.agbm'));
  await fs.access(join(fixture.directory, 'vectors.aghw'));
  await service.close();
  await fs.rm(join(fixture.directory, 'search.agbm'), { force: true });
  await fs.rm(join(fixture.directory, 'vectors.aghw'), { force: true });

  service = await fixture.open();
  const restored = await service.requireNote('persistent');
  assert.equal(restored.content, 'Updated durable body');
  assert.equal(restored.revision, 2);
  assert.equal(restored.createdAt, 10);
  assert.equal(restored.updatedAt, 20);
  assert.deepEqual(restored.tags, ['saved', 'updated']);
  assert.equal(await service.getNote('deleted'), null);
  assert.equal((await service.stats()).notes, 1);
  assert.equal((await service.searchNotes('durable', { mode: 'keyword' })).results[0].note.id, 'persistent');
  assert.equal((await service.searchNotes('persistent durable body', { mode: 'vector' })).results[0].note.id, 'persistent');
});

test('HTTP routes serve the local UI, complete CRUD, hybrid search, stats, and errors', async (t) => {
  const directory = await temporaryDirectory(t, 'aegis-semantic-notes-http-');
  const demo = await startNotesServer({
    directory,
    port: 0,
    service: { syncOnWrite: false, now: () => 123 },
    server: { maxBodyBytes: 512 },
  });
  t.after(() => demo.close());

  const root = await request(demo.server.url, 'GET', '/');
  assert.equal(root.status, 200);
  assert.match(root.headers.get('content-type'), /text\/html/u);
  assert.match(root.headers.get('content-security-policy'), /default-src 'none'/u);
  assert.match(root.body, /<title>Semantic Notes<\/title>/u);
  assert.match(root.body, /id="search-form"/u);
  assert.match(root.body, /id="note-form"/u);
  assert.doesNotMatch(root.body, /(?:src|href)="https?:/u);
  assert.equal((await request(demo.server.url, 'GET', '/healthz')).body.healthy, true);

  const created = await request(demo.server.url, 'POST', '/api/notes', {
    id: 'reading note', title: 'Reading list', content: 'Study local hybrid retrieval.', tags: ['reading'],
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.note.id, 'reading note');
  const encodedId = encodeURIComponent('reading note');
  assert.equal((await request(demo.server.url, 'GET', `/api/notes/${encodedId}`)).body.note.title, 'Reading list');
  assert.equal((await request(demo.server.url, 'GET', '/api/notes?limit=10&offset=0')).body.count, 1);

  const updated = await request(demo.server.url, 'PATCH', `/api/notes/${encodedId}`, {
    content: 'Study BM25, HNSW, and reciprocal rank fusion.', tags: ['reading', 'search'],
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.note.revision, 2);
  assert.equal(updated.body.note.updatedAt, 123);
  const search = await request(demo.server.url, 'GET', '/api/search?q=reciprocal&mode=hybrid&limit=5&candidateLimit=10');
  assert.equal(search.status, 200);
  assert.equal(search.body.mode, 'hybrid');
  assert.equal(search.body.results[0].note.id, 'reading note');
  assert.equal((await request(demo.server.url, 'GET', '/api/stats')).body.notes, 1);

  assert.equal((await request(demo.server.url, 'POST', '/api/notes', '{broken')).body.code, 'INVALID_JSON');
  assert.equal((await request(demo.server.url, 'POST', '/api/notes', { title: '' })).body.code, 'INVALID_REQUEST');
  assert.equal((await request(demo.server.url, 'POST', '/api/notes', {
    id: 'reading note', title: 'Duplicate',
  })).status, 409);
  assert.equal((await request(demo.server.url, 'POST', '/api/notes', {
    title: 'Too large', content: 'x'.repeat(600),
  })).status, 413);
  assert.equal((await request(demo.server.url, 'GET', '/api/search')).body.code, 'INVALID_QUERY');
  assert.equal((await request(demo.server.url, 'GET', '/api/search?q=x&mode=other')).body.code, 'INVALID_REQUEST');
  assert.equal((await request(demo.server.url, 'GET', '/api/notes?limit=nope')).body.code, 'INVALID_PARAMETER');
  assert.equal((await request(demo.server.url, 'GET', '/api/notes/missing')).status, 404);
  assert.equal((await request(demo.server.url, 'POST', '/api/search', {})).status, 405);
  assert.equal((await request(demo.server.url, 'GET', '/missing')).status, 404);
  const options = await fetch(`${demo.server.url}/api/notes`, { method: 'OPTIONS' });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('access-control-allow-origin'), '*');

  assert.equal((await request(demo.server.url, 'DELETE', `/api/notes/${encodedId}`)).body.deleted, true);
  assert.equal((await request(demo.server.url, 'DELETE', `/api/notes/${encodedId}`)).status, 404);
  await demo.server.close();
  assert.equal(demo.service.closed, false);
  await demo.service.createNote({ title: 'Service remains usable' });
  await assert.rejects(fetch(`${demo.server.url}/healthz`));
});

test('server factory validates ownership and closes the listener idempotently', async (t) => {
  const fixture = await serviceFixture(t);
  const service = await fixture.open();
  assert.throws(() => createNotesServer({}), /requires a NotesService/u);
  const server = createNotesServer(service);
  assert.ok(server instanceof NotesServer);
  await server.listen(0);
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/u);
  assert.equal(server.address().port, server.port);
  await assert.rejects(server.listen(0), /already listening/u);
  await Promise.all([server.close(), server.close()]);
  await assert.rejects(server.listen(0), /closed/u);
  await assert.rejects(startNotesServer({ directory: await temporaryDirectory(t), port: -1 }), /between 0 and 65535/u);
});
