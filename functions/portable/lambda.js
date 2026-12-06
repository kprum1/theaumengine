'use strict';

const { createPortableRuntime } = require('./repository_factory');
const { createAuthVerifier } = require('./auth_verifier');
const { createPortableApp } = require('./http_app');

let _app = null;

function _getApp() {
  if (_app) return _app;
  const runtime = createPortableRuntime({ env: process.env });
  const verifyBearerToken = createAuthVerifier({ firebaseAuth: runtime.firebaseAuth, env: process.env });
  _app = createPortableApp({ repo: runtime.repo, verifyBearerToken, env: process.env });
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
