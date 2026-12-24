# AegisDB semantic notes

A runnable local notes app combining BM25 keyword search, deterministic character n-gram embeddings, HNSW vector retrieval, and reciprocal rank fusion (RRF). It uses Node.js built-ins and AegisDB source modules only; no external APIs, models, packages, or network services are involved.

## Quickstart

Use Node.js 24 or newer. From the repository root:

```sh
node examples/semantic-notes/server.mjs
```

Open `http://127.0.0.1:3002` to create, edit, delete, and search notes. Choose **Hybrid**, **Keyword only**, or **Vector only** to compare rankings. `HOST`, `PORT`, and `SEMANTIC_NOTES_DIR` configure the listener and data directory; the default is `./semantic-notes-data`.

Stop with Ctrl+C. `SIGINT` and `SIGTERM` stop HTTP traffic, drain pending writes, and close AegisDB cleanly.

## HTTP API

Create a note and search for it:

```sh
curl -X POST http://127.0.0.1:3002/api/notes \
  -H 'content-type: application/json' \
  -d '{"id":"reading","title":"Database reading","content":"Compare B-trees and LSM trees.","tags":["database"]}'

curl 'http://127.0.0.1:3002/api/search?q=database&mode=hybrid&limit=10'
```

- `GET /api/notes?limit=100&offset=0` lists notes; `POST /api/notes` creates one from `{ id?, title, content?, tags? }`.
- `GET /api/notes/:id` reads a note; `PUT` or `PATCH` updates any of `title`, `content`, and `tags`; `DELETE` removes it.
- `GET /api/search?q=...&mode=hybrid&limit=10` returns ranked results with notes, source ranks, scores, and query diagnostics. Modes are `hybrid`, `keyword`, and `vector`; `candidateLimit` is also configurable.
- `GET /api/stats` reports index sizes and embedding settings. `GET /healthz` reports health. Errors return JSON `error` and `code` fields.

## Embed the service

```js
import { NotesService } from './examples/semantic-notes/notes-service.mjs';

const notes = await NotesService.open('./semantic-notes-data');
await notes.createNote({ title: 'Ideas', content: 'Build a local-first notebook.', tags: ['project'] });
console.log(await notes.searchNotes('local notebook', { mode: 'hybrid' }));
await notes.close();
```

Each mutation writes the note to WAL-backed LSM storage before updating BM25 and HNSW. On reopen, both indexes are rebuilt from those LSM records, so missing or stale auxiliary snapshots do not change the notes or their ranking. `syncOnWrite` defaults to `true`; tests and disposable demos can set it to `false`.

Embeddings use signed feature hashing over normalized Unicode character n-grams and are L2-normalized. They are deterministic across runs, language-independent, and useful for lexical and fuzzy similarity; they do not call a semantic model or claim model-grade understanding.

Run focused verification with:

```sh
node --test tests/example-semantic-notes.test.mjs tests/docs.test.mjs
```
