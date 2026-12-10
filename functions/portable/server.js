'use strict';

const http = require('http');
const { createPortableRuntime } = require('./repository_factory');
const { createAuthVerifier } = require('./auth_verifier');
const { createPortableApp } = require('./http_app');

const runtime = createPortableRuntime({ env: process.env });
const verifyBearerToken = createAuthVerifier({ firebaseAuth: runtime.firebaseAuth, env: process.env });
const app = createPortableApp({ repo: runtime.repo, verifyBearerToken, env: process.env });

const MAX_BODY_BYTES = 1024 * 1024;
const PORT = Number(process.env.PORT || 8080);

const server = http.createServer((req, res) => {
  const chunks = [];
  let size = 0;
  let aborted = false;

  req.on('error', () => {
    aborted = true;
    if (!res.headersSent) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
      res.end(JSON.stringify({ error: 'Request stream error' }));
    }
  });

  req.on('data', (chunk) => {
    if (aborted) return;
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      aborted = true;
      res.writeHead(413, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
      res.end(JSON.stringify({ error: 'Payload too large' }));
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  req.on('end', async () => {
    if (aborted || res.writableEnded) return;
    try {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const out = await app.handleRequest({
        method: req.method,
        path: req.url,
        headers: req.headers,
        rawBody,
      });
      if (!res.writableEnded) {
        res.writeHead(out.status, out.headers);
        res.end(out.body);
      }
    } catch (err) {
      console.error('[ClickContacts Portable Server] Unhandled request error:', err?.message || err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ error: 'Internal server error' }));
      }
    }
  });
});

server.headersTimeout = 15000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 65000;

async function shutdown(signal) {
  console.info(`[ClickContacts Portable Server] Received ${signal}; shutting down gracefully...`);
  server.close(async () => {
    try {
      if (runtime.pgPool && typeof runtime.pgPool.end === 'function') {
        await runtime.pgPool.end();
      }
    } catch (err) {
      console.error('[ClickContacts Portable Server] Error closing pgPool:', err?.message || err);
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

if (require.main === module) {
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  server.listen(PORT, () => {
    console.info(`[ClickContacts Portable Server] Listening on :${PORT}`);
  });
}

module.exports = { server, app, shutdown };
