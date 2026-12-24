import http from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { NotesService, NotesServiceError } from './notes-service.mjs';

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';
const DEFAULT_MAX_BODY_BYTES = 512 * 1024;

const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="description" content="Local semantic notes with keyword and vector search">
  <title>Semantic Notes</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, sans-serif; --accent: #6d5dfc; --muted: #6b7280; }
    * { box-sizing: border-box; }
    body { margin: 0; background: #f6f7fb; color: #171827; }
    main { width: min(1100px, 94vw); margin: 2rem auto; }
    h1, h2 { margin-top: 0; }
    .subtitle, .meta { color: var(--muted); }
    .layout { display: grid; grid-template-columns: minmax(0, 3fr) minmax(260px, 2fr); gap: 1rem; }
    .card { background: white; border: 1px solid #e3e5ee; border-radius: 14px; padding: 1.2rem; box-shadow: 0 5px 20px #2020400a; }
    form { display: grid; gap: .75rem; }
    .search-row { display: grid; grid-template-columns: 1fr 150px auto; gap: .6rem; }
    input, textarea, select, button { font: inherit; border-radius: 8px; border: 1px solid #c9ccda; padding: .7rem; }
    textarea { min-height: 180px; resize: vertical; }
    button { cursor: pointer; background: var(--accent); color: white; border-color: var(--accent); font-weight: 600; }
    button.secondary { background: transparent; color: var(--accent); }
    button.danger { background: #b42318; border-color: #b42318; }
    button:disabled { opacity: .5; cursor: wait; }
    #results { display: grid; gap: .75rem; margin-top: 1rem; }
    .note { border-top: 1px solid #e3e5ee; padding-top: .75rem; }
    .note h3 { margin: 0 0 .3rem; }
    .note p { white-space: pre-wrap; overflow-wrap: anywhere; }
    .tag { display: inline-block; background: #eeecff; color: #4938c7; border-radius: 999px; padding: .15rem .55rem; margin: .15rem; font-size: .85rem; }
    #status { min-height: 1.5rem; color: #8a1c13; }
    .actions { display: flex; gap: .6rem; flex-wrap: wrap; }
    @media (max-width: 760px) { .layout, .search-row { grid-template-columns: 1fr; } }
    @media (prefers-color-scheme: dark) {
      body { background: #11121a; color: #f2f2f7; }
      .card { background: #1b1d29; border-color: #343748; }
      .subtitle, .meta { color: #b2b6c7; }
      input, textarea, select { background: #11131d; color: #f2f2f7; border-color: #494d60; }
      .note { border-color: #343748; }
    }
  </style>
</head>
<body>
<main>
  <h1>Semantic Notes</h1>
  <p class="subtitle">Private local notes with BM25, deterministic character n-gram vectors, HNSW, and reciprocal rank fusion.</p>
  <div class="layout">
    <section class="card" aria-labelledby="search-heading">
      <h2 id="search-heading">Search</h2>
      <form id="search-form">
        <div class="search-row">
          <input id="query" name="q" type="search" placeholder="Try a title, topic, or phrase" aria-label="Search notes" required>
          <select id="mode" name="mode" aria-label="Search mode">
            <option value="hybrid">Hybrid</option>
            <option value="keyword">Keyword only</option>
            <option value="vector">Vector only</option>
          </select>
          <button type="submit">Search</button>
        </div>
      </form>
      <div id="results" aria-live="polite"></div>
    </section>
    <section class="card" aria-labelledby="editor-heading">
      <h2 id="editor-heading">New note</h2>
      <form id="note-form">
        <input id="note-id" type="hidden">
        <label>Title <input id="title" maxlength="256" required></label>
        <label>Content <textarea id="content" maxlength="262144" placeholder="Write something worth finding later"></textarea></label>
        <label>Tags <input id="tags" placeholder="comma, separated, tags"></label>
        <div class="actions">
          <button id="save" type="submit">Create note</button>
          <button id="cancel" class="secondary" type="button" hidden>Cancel edit</button>
          <button id="delete" class="danger" type="button" hidden>Delete</button>
        </div>
      </form>
      <p id="status" role="status"></p>
    </section>
  </div>
</main>
<script>
'use strict';
const results = document.getElementById('results');
const status = document.getElementById('status');
const editor = document.getElementById('note-form');

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: options.body ? { 'content-type': 'application/json' } : {},
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || 'Request failed');
  return body;
}

function element(name, className, value) {
  const node = document.createElement(name);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function showNotes(notes) {
  results.replaceChildren();
  if (notes.length === 0) {
    results.append(element('p', 'meta', 'No notes found.'));
    return;
  }
  for (const entry of notes) {
    const note = entry.note || entry;
    const card = element('article', 'note');
    card.append(element('h3', '', note.title));
    card.append(element('p', 'meta', 'Revision ' + note.revision + ' · ID ' + note.id));
    if (note.content) card.append(element('p', '', note.content));
    for (const tag of note.tags) card.append(element('span', 'tag', tag));
    const edit = element('button', 'secondary', 'Edit');
    edit.type = 'button';
    edit.addEventListener('click', () => editNote(note));
    card.append(edit);
    results.append(card);
  }
}

function editNote(note) {
  document.getElementById('editor-heading').textContent = 'Edit note';
  document.getElementById('note-id').value = note.id;
  document.getElementById('title').value = note.title;
  document.getElementById('content').value = note.content;
  document.getElementById('tags').value = note.tags.join(', ');
  document.getElementById('save').textContent = 'Save changes';
  document.getElementById('cancel').hidden = false;
  document.getElementById('delete').hidden = false;
  document.getElementById('title').focus();
}

function resetEditor() {
  editor.reset();
  document.getElementById('editor-heading').textContent = 'New note';
  document.getElementById('note-id').value = '';
  document.getElementById('save').textContent = 'Create note';
  document.getElementById('cancel').hidden = true;
  document.getElementById('delete').hidden = true;
}

async function loadNotes() {
  try {
    const body = await api('/api/notes?limit=100');
    showNotes(body.notes);
  } catch (error) { status.textContent = error.message; }
}

document.getElementById('search-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  status.textContent = '';
  const params = new URLSearchParams({
    q: document.getElementById('query').value,
    mode: document.getElementById('mode').value,
  });
  try { showNotes((await api('/api/search?' + params)).results); }
  catch (error) { status.textContent = error.message; }
});

editor.addEventListener('submit', async (event) => {
  event.preventDefault();
  status.textContent = '';
  const id = document.getElementById('note-id').value;
  const payload = {
    title: document.getElementById('title').value,
    content: document.getElementById('content').value,
    tags: document.getElementById('tags').value.split(',').map((tag) => tag.trim()).filter(Boolean),
  };
  try {
    await api(id ? '/api/notes/' + encodeURIComponent(id) : '/api/notes', {
      method: id ? 'PUT' : 'POST', body: JSON.stringify(payload),
    });
    resetEditor();
    await loadNotes();
  } catch (error) { status.textContent = error.message; }
});

document.getElementById('cancel').addEventListener('click', resetEditor);
document.getElementById('delete').addEventListener('click', async () => {
  const id = document.getElementById('note-id').value;
  if (!id) return;
  try {
    await api('/api/notes/' + encodeURIComponent(id), { method: 'DELETE' });
    resetEditor();
    await loadNotes();
  } catch (error) { status.textContent = error.message; }
});

loadNotes();
</script>
</body>
</html>
`;

class HTTPError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** @param {http.ServerResponse} response @param {number} status @param {unknown} value */
function sendJSON(response, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    'Content-Type': JSON_CONTENT_TYPE,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  response.end(body);
}

/** @param {http.ServerResponse} response */
function sendPage(response) {
  const body = Buffer.from(PAGE);
  response.writeHead(200, {
    'Content-Type': HTML_CONTENT_TYPE,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'",
  });
  response.end(body);
}

/** @param {unknown} value @param {string} name @param {number} [maximum=100] @returns {number} */
function queryInteger(value, name, maximum = 100) {
  if (!/^\d+$/u.test(String(value))) {
    throw new HTTPError(400, 'INVALID_PARAMETER', `${name} must be a non-negative integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) {
    throw new HTTPError(400, 'INVALID_PARAMETER', `${name} must be between 0 and ${maximum}`);
  }
  return parsed;
}

/** @param {string} value @returns {string} */
function pathId(value) {
  try {
    const decoded = decodeURIComponent(value);
    if (decoded.length === 0) throw new Error('empty ID');
    return decoded;
  } catch {
    throw new HTTPError(400, 'INVALID_ID', 'Path ID has invalid percent encoding');
  }
}

export class NotesServer {
  /** @param {NotesService} service @param {object} [options] */
  constructor(service, options = {}) {
    if (!(service instanceof NotesService)) throw new TypeError('NotesServer requires a NotesService');
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('NotesServer options must be an object');
    }
    this.service = service;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    if (!Number.isSafeInteger(this.maxBodyBytes) || this.maxBodyBytes < 1) {
      throw new RangeError('maxBodyBytes must be a positive safe integer');
    }
    this.server = http.createServer((request, response) => {
      this._handle(request, response).catch((error) => {
        if (response.headersSent || response.destroyed) {
          response.destroy();
          return;
        }
        this._sendError(response, error);
      });
    });
    this.sockets = new Set();
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    this.server.on('clientError', (_error, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
    this.host = null;
    this.port = null;
    this._closing = false;
    this._closePromise = null;
  }

  address() { return this.server.address(); }
  get url() { return `http://${this.host}:${this.port}`; }

  /** @param {number} [port=3002] @param {string} [host='127.0.0.1'] */
  async listen(port = 3002, host = '127.0.0.1') {
    if (this.server.listening) throw new Error('NotesServer is already listening');
    if (this._closing) throw new Error('NotesServer is closed');
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
      throw new RangeError('port must be between 0 and 65535');
    }
    await new Promise((resolveListen, reject) => {
      const onError = (error) => {
        this.server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.off('error', onError);
        resolveListen();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(port, host);
    });
    this.host = host;
    this.port = this.server.address().port;
    return this;
  }

  /** @param {http.IncomingMessage} request */
  async _readJSON(request) {
    const declared = Number(request.headers['content-length'] ?? 0);
    if (Number.isSafeInteger(declared) && declared > this.maxBodyBytes) {
      request.resume();
      throw new HTTPError(413, 'BODY_TOO_LARGE', `Request body exceeds ${this.maxBodyBytes} bytes`);
    }
    const body = await new Promise((resolveBody, reject) => {
      const chunks = [];
      let bytes = 0;
      let failed = false;
      request.on('data', (chunk) => {
        if (failed) return;
        bytes += chunk.length;
        if (bytes > this.maxBodyBytes) {
          failed = true;
          request.resume();
          reject(new HTTPError(413, 'BODY_TOO_LARGE', `Request body exceeds ${this.maxBodyBytes} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      request.once('end', () => {
        if (!failed) resolveBody(Buffer.concat(chunks, bytes));
      });
      request.once('aborted', () => {
        if (!failed) {
          failed = true;
          reject(new HTTPError(400, 'REQUEST_ABORTED', 'Request body was aborted'));
        }
      });
      request.once('error', (error) => {
        if (!failed) {
          failed = true;
          reject(error);
        }
      });
    });
    if (body.length === 0) throw new HTTPError(400, 'INVALID_JSON', 'A JSON request body is required');
    try {
      return JSON.parse(body.toString('utf8'));
    } catch {
      throw new HTTPError(400, 'INVALID_JSON', 'Request body must contain valid JSON');
    }
  }

  /** @param {string} actual @param {...string} expected */
  _method(actual, ...expected) {
    if (!expected.includes(actual)) {
      throw new HTTPError(405, 'METHOD_NOT_ALLOWED', `Method ${actual} is not allowed; use ${expected.join(' or ')}`);
    }
  }

  /** @param {http.IncomingMessage} request @param {http.ServerResponse} response */
  async _handle(request, response) {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const method = request.method ?? 'GET';
    if (method === 'OPTIONS') {
      response.writeHead(204);
      response.end();
      return;
    }
    let url;
    try {
      url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    } catch {
      throw new HTTPError(400, 'INVALID_URL', 'Malformed request URL');
    }
    const path = url.pathname.length > 1 && url.pathname.endsWith('/')
      ? url.pathname.slice(0, -1) : url.pathname;

    if (path === '/') {
      this._method(method, 'GET');
      sendPage(response);
      return;
    }
    if (path === '/healthz') {
      this._method(method, 'GET');
      const healthy = !this._closing && !this.service.closed;
      sendJSON(response, healthy ? 200 : 503, { status: healthy ? 'ok' : 'unavailable', healthy });
      return;
    }
    if (path === '/api/notes') {
      if (method === 'GET') {
        const limit = url.searchParams.has('limit') ? queryInteger(url.searchParams.get('limit'), 'limit') : 100;
        const offset = url.searchParams.has('offset')
          ? queryInteger(url.searchParams.get('offset'), 'offset', Number.MAX_SAFE_INTEGER) : 0;
        const notes = await this.service.listNotes({ limit, offset });
        sendJSON(response, 200, { notes, count: notes.length, limit, offset });
        return;
      }
      this._method(method, 'POST');
      const note = await this.service.createNote(await this._readJSON(request));
      sendJSON(response, 201, { note });
      return;
    }
    if (path === '/api/search') {
      this._method(method, 'GET');
      const query = url.searchParams.get('q') ?? url.searchParams.get('query');
      if (query === null) throw new HTTPError(400, 'INVALID_QUERY', 'q query parameter is required');
      const result = await this.service.searchNotes(query, {
        mode: url.searchParams.get('mode') ?? 'hybrid',
        limit: url.searchParams.has('limit') ? queryInteger(url.searchParams.get('limit'), 'limit') : undefined,
        candidateLimit: url.searchParams.has('candidateLimit')
          ? queryInteger(url.searchParams.get('candidateLimit'), 'candidateLimit', Number.MAX_SAFE_INTEGER) : undefined,
      });
      sendJSON(response, 200, result);
      return;
    }
    if (path === '/api/stats') {
      this._method(method, 'GET');
      sendJSON(response, 200, await this.service.stats());
      return;
    }
    const match = /^\/api\/notes\/([^/]+)$/u.exec(path);
    if (match !== null) {
      const id = pathId(match[1]);
      if (method === 'GET') {
        sendJSON(response, 200, { note: await this.service.requireNote(id) });
        return;
      }
      if (method === 'DELETE') {
        if (!await this.service.deleteNote(id)) {
          throw new NotesServiceError('NOTE_NOT_FOUND', `Note not found: ${id}`, 404);
        }
        sendJSON(response, 200, { deleted: true, id });
        return;
      }
      this._method(method, 'PUT', 'PATCH');
      const note = await this.service.updateNote(id, await this._readJSON(request));
      sendJSON(response, 200, { note });
      return;
    }
    throw new HTTPError(404, 'NOT_FOUND', 'Endpoint not found');
  }

  /** @param {http.ServerResponse} response @param {unknown} error */
  _sendError(response, error) {
    let status = 500;
    let code = 'INTERNAL_ERROR';
    let message = 'Internal server error';
    if (error instanceof HTTPError || error instanceof NotesServiceError) {
      status = error.status;
      code = error.code;
      message = error.message;
    } else if (error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError) {
      status = 400;
      code = 'INVALID_REQUEST';
      message = error.message;
    }
    sendJSON(response, status, { error: message, code });
  }

  async close() {
    if (this._closePromise !== null) return this._closePromise;
    this._closing = true;
    this._closePromise = (async () => {
      if (!this.server.listening) return;
      const closed = new Promise((resolveClose, reject) => {
        this.server.close((error) => error ? reject(error) : resolveClose());
      });
      this.server.closeIdleConnections();
      await closed;
    })();
    return this._closePromise;
  }
}

/** @param {NotesService} service @param {object} [options] */
export function createNotesServer(service, options = {}) {
  return new NotesServer(service, options);
}

/** @param {object} [options] */
export async function startNotesServer(options = {}) {
  const service = await NotesService.open(options.directory ?? options.dataDir ?? './semantic-notes-data', options.service);
  let server;
  try {
    server = new NotesServer(service, options.server);
    await server.listen(options.port ?? 3002, options.host ?? '127.0.0.1');
  } catch (error) {
    await service.close();
    throw error;
  }
  return {
    service,
    server,
    async close() {
      await server.close();
      await service.close();
    },
  };
}

async function main() {
  const demo = await startNotesServer({
    directory: process.env.SEMANTIC_NOTES_DIR ?? './semantic-notes-data',
    port: process.env.PORT === undefined ? 3002 : Number(process.env.PORT),
    host: process.env.HOST ?? '127.0.0.1',
  });
  console.log(`AegisDB semantic notes listening at ${demo.server.url}`);
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; closing semantic notes`);
    try {
      await demo.close();
      process.exitCode = 0;
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

export default NotesServer;
