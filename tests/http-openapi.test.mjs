import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { HTTPServer } from '../src/server/http-server.mjs';

const source = await readFile(new URL('../src/server/http-server.mjs', import.meta.url), 'utf8');

async function setup(t, options = {}) {
  const server = new HTTPServer(null, { dashboard: false, ...options });
  await server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  return { server, base: `http://127.0.0.1:${server.port}` };
}

async function fetchDocument(env, path = '/openapi.json', headers) {
  const response = await fetch(`${env.base}${path}`, { headers });
  const body = await response.json();
  return { response, body };
}

function registeredRoutes() {
  const block = /const ROUTES = Object\.freeze\(\{([\s\S]*?)\}\);/u.exec(source);
  assert.ok(block, 'ROUTES must remain statically inspectable');
  const routes = [...block[1].matchAll(/'([^']+)': \['([^']+)'\]/g)]
    .map((match) => ({ path: match[1], method: match[2] }));
  assert.ok(routes.length >= 16);
  assert.match(source, /kvKey === null \? ROUTES\[path\] : \['GET', 'PUT', 'DELETE'\]/u);
  for (const method of ['GET', 'PUT', 'DELETE']) routes.push({ path: '/api/v1/kv/:key', method });
  return routes;
}

function resolveReference(document, reference) {
  assert.match(reference, /^#\//u, `Only local references are expected: ${reference}`);
  let value = document;
  for (const part of reference.slice(2).split('/')) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    assert.ok(value !== null && typeof value === 'object' && Object.hasOwn(value, key), `Unresolved ${reference}`);
    value = value[key];
  }
  return value;
}

function assertLocalReferencesResolve(document) {
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    if (typeof value.$ref === 'string') resolveReference(document, value.$ref);
    for (const item of Object.values(value)) visit(item);
  };
  visit(document);
}

test('GET /openapi.json serves a complete OpenAPI 3.1 JSON document with discovery metadata', async (t) => {
  const env = await setup(t, { corsOrigin: 'https://console.example.test' });
  const { response, body: document } = await fetchDocument(env, '/openapi.json/?download=1');

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://console.example.test');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(document.openapi, '3.1.0');
  assert.equal(document.jsonSchemaDialect, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(document.info.title, 'AegisDB HTTP API');
  assert.match(document.info.version, /^\d+\.\d+\.\d+$/u);
  assert.ok(document.info.description.length > 100);
  assert.deepEqual(document.servers, [{ url: '/', description: 'The server that returned this document' }]);
  assert.deepEqual(document.security, [{ bearerAuth: [] }]);
  assert.equal(document.components.securitySchemes.bearerAuth.type, 'http');
  assert.equal(document.components.securitySchemes.bearerAuth.scheme, 'bearer');
  assert.match(document.components.securitySchemes.bearerAuth.description, /Authorization: Bearer/u);
  assert.deepEqual(document['x-cors'].allowedMethods, ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']);
  assert.deepEqual(document['x-cors'].allowedHeaders, ['Authorization', 'Content-Type']);
  assert.equal(document['x-cors'].preflightAuthentication, 'none');
  assertLocalReferencesResolve(document);

  const repeated = await fetchDocument(env);
  assert.deepEqual(repeated.body, document, 'The built-in document must be deterministic');
});

test('every statically registered and dynamic KV route and method appears exactly once in paths', async (t) => {
  const env = await setup(t);
  const { body: document } = await fetchDocument(env);
  const routes = registeredRoutes();
  const expectedPaths = [...new Set(routes.map(({ path }) => path.replace(/:([A-Za-z]+)/g, '{$1}')))].sort();
  assert.deepEqual(Object.keys(document.paths).sort(), expectedPaths);

  const operationIds = new Set();
  for (const { path, method } of routes) {
    const openAPIPath = path.replace(/:([A-Za-z]+)/g, '{$1}');
    const operation = document.paths[openAPIPath]?.[method.toLowerCase()];
    assert.ok(operation, `Missing ${method} ${openAPIPath}`);
    assert.equal(typeof operation.summary, 'string');
    assert.ok(operation.summary.length > 0);
    assert.equal(typeof operation.operationId, 'string');
    assert.ok(!operationIds.has(operation.operationId), `Duplicate operationId ${operation.operationId}`);
    operationIds.add(operation.operationId);
    assert.ok(operation.responses && Object.keys(operation.responses).length >= 5, `${method} ${path} needs success and error responses`);
    for (const [status, response] of Object.entries(operation.responses)) {
      assert.match(status, /^[1-5]\d\d$/u);
      if (response.$ref) resolveReference(document, response.$ref);
      else assert.equal(typeof response.description, 'string');
    }
  }
});

test('path, query, JSON, raw-body, success, and streaming schemas describe the actual HTTP contract', async (t) => {
  const env = await setup(t);
  const { body: document } = await fetchDocument(env);

  const keyParameters = document.paths['/api/v1/kv/{key}'].parameters;
  assert.equal(keyParameters.length, 1);
  assert.deepEqual(keyParameters[0], {
    name: 'key',
    in: 'path',
    required: true,
    description: 'Percent-encoded UTF-8 storage key.',
    schema: { type: 'string', minLength: 1 },
  });

  const queryParameters = document.paths['/api/v1/kv'].get.parameters;
  assert.deepEqual(queryParameters.map(({ name, in: location }) => [name, location]), [
    ['prefix', 'query'], ['limit', 'query'],
  ]);
  assert.equal(queryParameters[1].schema.minimum, 0);
  assert.equal(queryParameters[1].schema.maximum, 10_000);
  assert.equal(queryParameters[1].schema.default, 100);

  const putContent = document.paths['/api/v1/kv/{key}'].put.requestBody.content;
  assert.deepEqual(Object.keys(putContent).sort(), [
    'application/json', 'application/octet-stream', 'text/plain',
  ]);
  assert.equal(putContent['application/octet-stream'].schema.format, 'binary');
  assert.equal(document.components.schemas.KVWrite.anyOf.length, 2);

  for (const path of [
    '/api/v1/sql',
    '/api/v1/admin/explain',
    '/api/v1/promql/query',
    '/api/v1/promql/query_range',
    '/api/v1/tsdb/ingest',
  ]) {
    const body = document.paths[path].post.requestBody;
    assert.equal(body.required, true, `${path} requires a JSON body`);
    assert.ok(body.content['application/json'].schema.$ref, `${path} needs a body schema`);
  }
  assert.deepEqual(document.components.schemas.SQLRequest.required, ['query']);
  assert.deepEqual(document.components.schemas.PromQLInstantRequest.required, ['query']);
  for (const alias of ['time', 'timestamp', 'ts']) {
    assert.ok(document.components.schemas.PromQLInstantRequest.properties[alias]);
  }
  for (const alias of ['start', 'startTs', 'end', 'endTs', 'step', 'stepMs']) {
    assert.ok(document.components.schemas.PromQLRangeRequest.properties[alias]);
  }
  assert.equal(document.components.schemas.TSDBIngestRequest.oneOf.length, 5);
  assert.equal(document.paths['/api/v1/tsdb/ingest'].post.responses['201'].content['application/json'].schema.$ref,
    '#/components/schemas/IngestResult');
  assert.ok(document.paths['/api/v1/events'].get.responses['200'].content['text/event-stream']);
  assert.ok(document.paths['/metrics'].get.responses['200'].content['text/plain']);
  assert.ok(document.paths['/'].get.responses['200'].content['text/html']);
  assert.ok(document.paths['/'].get.responses['200'].content['application/json']);
});

test('all operations declare shared errors and only health and readiness bypass Bearer security', async (t) => {
  const env = await setup(t);
  const { body: document } = await fetchDocument(env);
  assert.deepEqual(Object.keys(document.components.responses).sort(), [
    'BadRequest', 'Forbidden', 'InternalError', 'MethodNotAllowed', 'NotFound',
    'PayloadTooLarge', 'ServiceUnavailable', 'TooManyRequests', 'Unauthorized',
  ]);
  for (const response of Object.values(document.components.responses)) {
    assert.equal(response.content['application/json'].schema.$ref, '#/components/schemas/Error');
  }
  assert.deepEqual(document.components.schemas.Error.required, ['error', 'code']);

  const publicPaths = new Set(['/healthz', '/readyz']);
  for (const [path, item] of Object.entries(document.paths)) {
    for (const method of ['get', 'put', 'post', 'delete']) {
      const operation = item[method];
      if (!operation) continue;
      for (const status of ['400', '405', '429', '500']) {
        assert.ok(operation.responses[status], `${method.toUpperCase()} ${path} lacks ${status}`);
      }
      if (publicPaths.has(path)) {
        assert.deepEqual(operation.security, []);
        assert.equal(operation.responses['401'], undefined);
      } else {
        assert.equal(operation.security, undefined, `${path} should inherit global Bearer security`);
        assert.ok(operation.responses['401'], `${method.toUpperCase()} ${path} lacks 401`);
      }
      if (method === 'post' || method === 'put') assert.ok(operation.responses['413']);
    }
  }
  assert.ok(document.paths['/readyz'].get.responses['503']);
  assert.ok(document.paths['/api/v1/kv/{key}'].get.responses['404']);
  assert.ok(document.paths['/api/v1/raft/status'].get.responses['503']);
  assert.ok(document.components.responses.Unauthorized.headers['WWW-Authenticate']);
  assert.ok(document.components.responses.MethodNotAllowed.headers.Allow);
  assert.ok(document.components.responses.TooManyRequests.headers['Retry-After']);
});

test('OpenAPI follows dashboard Bearer authentication while health, readiness, and preflight stay public', async (t) => {
  const env = await setup(t, { authToken: 'openapi-test-token' });

  for (const path of ['/openapi.json', '/']) {
    const missing = await fetch(`${env.base}${path}`);
    assert.equal(missing.status, 401, path);
    assert.equal(missing.headers.get('access-control-allow-origin'), '*');
    assert.match(missing.headers.get('www-authenticate'), /^Bearer /u);
    assert.deepEqual(await missing.json(), {
      error: 'A valid bearer token is required', code: 'UNAUTHORIZED',
    });

    const wrong = await fetch(`${env.base}${path}`, { headers: { authorization: 'Bearer wrong' } });
    assert.equal(wrong.status, 401, path);
    await wrong.arrayBuffer();
  }

  const valid = await fetchDocument(env, '/openapi.json', { authorization: 'Bearer openapi-test-token' });
  assert.equal(valid.response.status, 200);
  assert.equal(valid.body.openapi, '3.1.0');

  for (const path of ['/healthz', '/readyz']) {
    const response = await fetch(`${env.base}${path}`);
    assert.equal(response.status, 200, path);
    await response.arrayBuffer();
  }

  const preflight = await fetch(`${env.base}/openapi.json`, {
    method: 'OPTIONS',
    headers: {
      origin: 'https://client.example.test',
      'access-control-request-method': 'GET',
      'access-control-request-headers': 'Authorization',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, POST, PUT, DELETE, OPTIONS');
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Authorization, Content-Type');
  assert.equal(preflight.headers.get('access-control-max-age'), '600');
  await preflight.arrayBuffer();
});

test('OpenAPI supports RBAC session verification without adding an operation-specific permission', async (t) => {
  const rbac = {
    verifySession(token) {
      if (token !== 'valid-session') throw new Error('invalid session');
      return { sub: 'reader', tenantId: 'test-tenant' };
    },
    assertAuthorized() {
      throw new Error('The document endpoint must not require a data permission');
    },
  };
  const env = await setup(t, { rbac });
  assert.equal((await fetch(`${env.base}/openapi.json`)).status, 401);
  const valid = await fetchDocument(env, '/openapi.json', { authorization: 'Bearer valid-session' });
  assert.equal(valid.response.status, 200);
  assert.equal(valid.body.info.title, 'AegisDB HTTP API');
});

test('method errors retain JSON error and CORS behavior, and JSON dashboard discovery lists OpenAPI', async (t) => {
  const env = await setup(t, { corsOrigin: 'https://console.example.test' });
  const wrongMethod = await fetch(`${env.base}/openapi.json`, { method: 'POST' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
  assert.equal(wrongMethod.headers.get('access-control-allow-origin'), 'https://console.example.test');
  assert.deepEqual(await wrongMethod.json(), {
    error: 'Method POST is not allowed for this endpoint', code: 'METHOD_NOT_ALLOWED',
  });

  const dashboard = await fetch(`${env.base}/`);
  assert.equal(dashboard.status, 200);
  const description = await dashboard.json();
  assert.ok(description.endpoints.includes('GET /openapi.json'));
});
