# Evolution Task: OpenAPI 3.1 Spec Endpoint

Inspect `src/server/http-server.mjs`, `docs/API_REFERENCE.md`, and `tests/http-server.test.mjs`.
Implement a clean built-in `GET /openapi.json` endpoint (exempt from auth only? No — follow the existing auth behavior or document clearly; best: allow public read alongside `/healthz`? Actually keep it consistent with `GET /` dashboard description and verify with tests!).
Requirements:
- Return a valid OpenAPI 3.1 JSON document describing every registered `HTTPServer` route, method, query/body schema, auth scheme (Bearer), and error responses.
- Keep zero external dependencies and preserve all existing HTTP routes and tests.
- Add `tests/http-openapi.test.mjs` validating JSON shape, verifying every registered route in `http-server.mjs` is present in `paths`, and checking auth/CORS behavior.
- Update `docs/API_REFERENCE.md` so `tests/docs.test.mjs` passes (note `tests/docs.test.mjs` checks HTTP route coverage!). Do NOT touch `.github/` or `scripts/`. Run `npm test` until exit code 0.