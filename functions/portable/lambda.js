'use strict';

const admin = require('firebase-admin');
const { createFirestoreRepository } = require('../lib/firestore_repository');
const { createAuthVerifier } = require('./auth_verifier');
const { createPortableApp } = require('./http_app');

let _app = null;

function _getApp() {
  if (_app) return _app;
  if (!admin.apps.length) admin.initializeApp();
  const db = admin.firestore();
  const repo = createFirestoreRepository(db);
  const verifyBearerToken = createAuthVerifier({ firebaseAuth: admin.auth(), env: process.env });
  _app = createPortableApp({ repo, verifyBearerToken, env: process.env });
  return _app;
}

exports.handler = async (event) => {
  const app = _getApp();
  const method = event?.requestContext?.http?.method || event?.httpMethod || 'GET';
  const path = event?.rawPath || event?.path || '/';
  const rawBody = event?.isBase64Encoded && event?.body
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : (event?.body || '');

  const out = await app.handleRequest({
    method,
    path,
    headers: event?.headers || {},
    rawBody,
  });

  return {
    statusCode: out.status,
    headers: out.headers,
    body: out.body,
  };
};
