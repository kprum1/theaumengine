'use strict';

const crypto = require('crypto');

const _jwksCache = new Map();

function _decodeBase64UrlJson(segment) {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((segment.length + 3) % 4);
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
}

async function _fetchJwks(jwksUrl) {
  const now = Date.now();
  const cached = _jwksCache.get(jwksUrl);
  if (cached && cached.expiresAt > now) return cached.keys;

  const resp = await fetch(jwksUrl, { signal: AbortSignal.timeout(8000) });
  if (!resp.ok) throw new Error(`JWKS fetch failed (${resp.status})`);
  const data = await resp.json();
  const keys = Array.isArray(data?.keys) ? data.keys : [];
  _jwksCache.set(jwksUrl, { keys, expiresAt: now + 15 * 60 * 1000 });
  return keys;
}

async function verifyOidcJwt(token, { jwksUrl, issuer, audience, jwksKeys = null }) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed JWT');
  const [headerB64, payloadB64, sigB64] = parts;
  const header = _decodeBase64UrlJson(headerB64);
  const payload = _decodeBase64UrlJson(payloadB64);

  if (header.alg !== 'RS256') throw new Error(`Unsupported JWT alg: ${header.alg}`);
  const keys = Array.isArray(jwksKeys) ? jwksKeys : await _fetchJwks(jwksUrl);
  const jwk = keys.find(k => !header.kid || k.kid === header.kid);
  if (!jwk) throw new Error('Matching JWKS key not found');

  const keyObj = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const sigBuf = Buffer.from(sigB64.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const valid = crypto.verify('RSA-SHA256', Buffer.from(`${headerB64}.${payloadB64}`), keyObj, sigBuf);
  if (!valid) throw new Error('Invalid JWT signature');

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === 'number' && payload.exp < nowSec) throw new Error('JWT expired');
  if (issuer && payload.iss !== issuer) throw new Error('Invalid JWT issuer');
  if (audience) {
    const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud || payload.client_id];
    if (!audList.includes(audience)) throw new Error('Invalid JWT audience');
  }

  return {
    uid: String(payload.sub || payload.user_id || ''),
    email: String(payload.email || '').toLowerCase(),
    claims: payload,
  };
}

function createAuthVerifier({ firebaseAuth = null, env = process.env, jwksKeys = null } = {}) {
  return async function verifyBearerToken(authHeader) {
    const raw = String(authHeader || '').trim();
    const m = raw.match(/^Bearer\s+(.+)$/i);
    if (!m || !m[1]) {
      const err = new Error('Missing Bearer token');
      err.code = 'unauthenticated';
      throw err;
    }
    const token = m[1].trim();
    const provider = String(env.AUTH_PROVIDER || (env.OIDC_JWKS_URL ? 'oidc_jwks' : 'firebase')).toLowerCase();

    if (provider === 'oidc_jwks') {
      if (!env.OIDC_JWKS_URL && !jwksKeys) {
        throw new Error('OIDC_JWKS_URL is required when AUTH_PROVIDER=oidc_jwks');
      }
      const verified = await verifyOidcJwt(token, {
        jwksUrl: env.OIDC_JWKS_URL,
        issuer: env.OIDC_ISSUER || null,
        audience: env.OIDC_AUDIENCE || null,
        jwksKeys,
      });
      if (!verified.uid) throw new Error('JWT missing sub claim');
      return verified;
    }

    if (!firebaseAuth || typeof firebaseAuth.verifyIdToken !== 'function') {
      throw new Error('Firebase Auth verifier unavailable; set AUTH_PROVIDER=oidc_jwks for standalone OIDC/Cognito');
    }
    const decoded = await firebaseAuth.verifyIdToken(token);
    return {
      uid: decoded.uid,
      email: String(decoded.email || '').toLowerCase(),
      claims: decoded,
    };
  };
}

module.exports = {
  verifyOidcJwt,
  createAuthVerifier,
};
