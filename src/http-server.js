import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

const MAX_JSON_BYTES = 2048;
const SSE_HEARTBEAT_MS = 25_000;

const STATIC_ROUTES = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
  ['/styles.css', { file: 'styles.css', type: 'text/css; charset=utf-8' }],
  ['/manifest.json', { file: 'manifest.json', type: 'application/manifest+json; charset=utf-8' }],
  ['/icon.svg', { file: 'icon.svg', type: 'image/svg+xml' }],
  ['/favicon.ico', { file: 'icon.svg', type: 'image/svg+xml' }],
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

function sendNoContent(response) {
  response.writeHead(204, {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end();
}

async function readJsonBody(request) {
  const chunks = [];
  let total = 0;

  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_JSON_BYTES) {
      throw new HttpError(413, 'Request payload too large.');
    }
    chunks.push(chunk);
  }

  if (total === 0) return {};
  const raw = Buffer.concat(chunks, total).toString('utf8').trim();
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'Request body must be a JSON object.');
    }
    return parsed;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'Invalid JSON request body.');
  }
}

export function createHttpServer({
  publicDir,
  getState,
  handlers,
  cacheStatic = process.env.NODE_ENV === 'production',
}) {
  const staticCache = new Map();
  const sseClients = new Set();
  let lastBroadcastPayload = null;

  async function loadAsset(route) {
    if (cacheStatic && staticCache.has(route.file)) {
      return staticCache.get(route.file);
    }

    const content = await readFile(path.join(publicDir, route.file));
    const etag = `"${crypto.createHash('sha256').update(content).digest('base64url').slice(0, 16)}"`;
    const asset = { content, etag, type: route.type };
    if (cacheStatic) staticCache.set(route.file, asset);
    return asset;
  }

  function broadcastState(force = false) {
    const payload = JSON.stringify(getState());
    if (!force && payload === lastBroadcastPayload) return;
    lastBroadcastPayload = payload;
    if (sseClients.size === 0) return;

    const frame = `event: status\ndata: ${payload}\n\n`;
    for (const client of sseClients) {
      if (!client.writableEnded && !client.destroyed) {
        client.write(frame);
      } else {
        sseClients.delete(client);
      }
    }
  }

  const sseHeartbeat = setInterval(() => {
    for (const client of sseClients) {
      if (!client.writableEnded && !client.destroyed) {
        client.write(': keepalive\n\n');
      } else {
        sseClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_MS);
  sseHeartbeat.unref();

  const server = http.createServer(async (request, response) => {
    const method = request.method || 'GET';
    const pathname = new URL(request.url || '/', 'http://localhost').pathname;

    try {
      if ((method === 'GET' || method === 'HEAD') && STATIC_ROUTES.has(pathname)) {
        const asset = await loadAsset(STATIC_ROUTES.get(pathname));
        const headers = {
          'Content-Type': asset.type,
          'Cache-Control': 'no-cache',
          ETag: asset.etag,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        };
        if (request.headers['if-none-match'] === asset.etag) {
          response.writeHead(304, headers);
          response.end();
          return;
        }
        response.writeHead(200, {
          ...headers,
          'Content-Length': asset.content.length,
        });
        response.end(method === 'HEAD' ? undefined : asset.content);
        return;
      }

      if (method === 'GET' && pathname === '/api/status') {
        sendJson(response, 200, getState());
        return;
      }

      if (method === 'GET' && pathname === '/api/events') {
        response.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'X-Content-Type-Options': 'nosniff',
        });
        response.flushHeaders?.();
        const payload = JSON.stringify(getState());
        lastBroadcastPayload = payload;
        response.write(`event: status\ndata: ${payload}\n\n`);
        sseClients.add(response);
        request.on('close', () => {
          sseClients.delete(response);
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/device' && handlers.device) {
        const body = await readJsonBody(request);
        const result = await handlers.device(body);
        sendJson(response, result.status, result.body);
        return;
      }

      if (method === 'POST' && pathname === '/api/pair') {
        const result = await handlers.pair();
        sendJson(response, result.status, result.body);
        return;
      }

      if (method === 'POST' && pathname === '/api/pair/code') {
        const body = await readJsonBody(request);
        const result = await handlers.pairCode(body);
        sendJson(response, result.status, result.body);
        return;
      }

      if (method === 'POST' && pathname === '/api/key') {
        const body = await readJsonBody(request);
        const result = await handlers.key(body);
        if (result.status === 204) sendNoContent(response);
        else sendJson(response, result.status, result.body);
        return;
      }

      if (method === 'POST' && pathname === '/api/text') {
        const body = await readJsonBody(request);
        const result = await handlers.text(body);
        if (result.status === 204) sendNoContent(response);
        else sendJson(response, result.status, result.body);
        return;
      }

      if (method === 'POST' && pathname === '/api/reconnect') {
        const result = await handlers.reconnect();
        sendJson(response, result.status, result.body);
        return;
      }

      sendJson(response, 404, { error: 'Not found.' });
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(response, error.status, { error: error.message });
        return;
      }
      if (error?.code === 'ENOENT') {
        sendJson(response, 404, { error: 'Not found.' });
        return;
      }
      sendJson(response, 500, { error: error?.message || 'Internal server error.' });
    }
  });

  function close() {
    clearInterval(sseHeartbeat);
    for (const client of sseClients) {
      client.end();
    }
    sseClients.clear();
    server.close();
    server.closeAllConnections?.();
  }

  return { server, broadcastState, close };
}
