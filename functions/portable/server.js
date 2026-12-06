'use strict';

const http = require('http');
const admin = require('firebase-admin');
const { createFirestoreRepository } = require('../lib/firestore_repository');
const { createAuthVerifier } = require('./auth_verifier');
const { createPortableApp } = require('./http_app');

if (!admin.apps.length) {
  admin.initializeApp();
}

const db = admin.firestore();
const repo = createFirestoreRepository(db);
const verifyBearerToken = createAuthVerifier({ firebaseAuth: admin.auth(), env: process.env });
const app = createPortableApp({ repo, verifyBearerToken, env: process.env });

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
