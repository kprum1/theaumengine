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
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Payload too large' }));
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', async () => {
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const out = await app.handleRequest({
      method: req.method,
      path: req.url,
      headers: req.headers,
      rawBody,
    });
    res.writeHead(out.status, out.headers);
    res.end(out.body);
  });
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.info(`[ClickContacts Portable Server] Listening on :${PORT}`);
  });
}

module.exports = { server, app };
