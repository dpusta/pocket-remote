import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHttpServer } from '../src/http-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '..', 'public');

test('serves static files with ETag 304 caching, JSON validation, and live SSE broadcasts', async () => {
  const state = { phase: 'searching', device: null, powered: null, volume: null, error: null, paired: false };
  const receivedKeys = [];

  const app = createHttpServer({
    publicDir,
    getState: () => ({ ...state }),
    cacheStatic: true,
    handlers: {
      async pair() { return { status: 202, body: state }; },
      async pairCode() { return { status: 202, body: state }; },
      async key(body) {
        receivedKeys.push(body);
        return { status: 204 };
      },
      async text() { return { status: 204 }; },
      async reconnect() { return { status: 202, body: state }; },
    },
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  // 1. Static asset + ETag -> 304 Not Modified
  const first = await fetch(`${baseUrl}/`);
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.ok(etag);
  assert.equal(first.headers.get('cache-control'), 'no-cache');

  const second = await fetch(`${baseUrl}/`, { headers: { 'If-None-Match': etag } });
  assert.equal(second.status, 304);

  // 2. Malformed JSON returns 400 JSON (not HTML)
  const badJson = await fetch(`${baseUrl}/api/key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{broken',
  });
  assert.equal(badJson.status, 400);
  const badBody = await badJson.json();
  assert.match(badBody.error, /Invalid JSON/i);

  // 3. Oversized payload returns 413 JSON
  const huge = await fetch(`${baseUrl}/api/text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'a'.repeat(3000) }),
  });
  assert.equal(huge.status, 413);

  // 4. Valid key POST returns 204
  const okKey = await fetch(`${baseUrl}/api/key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: 'up', direction: 'short' }),
  });
  assert.equal(okKey.status, 204);
  assert.deepEqual(receivedKeys, [{ key: 'up', direction: 'short' }]);

  // 5. SSE stream pushes initial state and subsequent state changes immediately
  const abort = new AbortController();
  const sseRes = await fetch(`${baseUrl}/api/events`, { signal: abort.signal });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);

  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();

  const chunk1 = decoder.decode((await reader.read()).value);
  assert.match(chunk1, /"phase":"searching"/);

  state.phase = 'connected';
  state.device = { name: 'Den TV', host: '192.168.1.197' };
  app.broadcastState();

  const chunk2 = decoder.decode((await reader.read()).value);
  assert.match(chunk2, /"phase":"connected"/);
  assert.match(chunk2, /"name":"Den TV"/);

  abort.abort();
  app.close();
});
