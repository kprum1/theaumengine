'use strict';

const crypto = require('crypto');

const _jwksCache = new Map();

const CLOCK_SKEW_SEC = 5;

function _authError(message) {
  const err = new Error(message);
  err.code = 'unauthenticated';
  return err;
}

function _decodeBase64UrlJson(segment) {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((segment.length + 3) % 4);
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
}

async function _fetchJwks(jwksUrl, { forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh) {
    const cached = _jwksCache.get(jwksUrl);
    if (cached && cached.expiresAt > now) return cached.keys;
  }

  const resp = await fetch(jwksUrl, { signal: AbortSignal.timeout(8000) });
  if (!resp.ok) throw _authError(`JWKS fetch failed (${resp.status})`);
  const data = await resp.json();
  const keys = Array.isArray(data?.keys) ? data.keys : [];
  _jwksCache.set(jwksUrl, { keys, expiresAt: now + 15 * 60 * 1000 });
  return keys;
}

function _selectJwk(keys, header) {
  if (!Array.isArray(keys) || keys.length === 0) return null;
  if (header.kid) {
    return keys.find(k => k.kid === header.kid) || null;
  }
  // Only allow omitted kid when JWKS has a single signing key to avoid key confusion
  return keys.length === 1 ? keys[0] : null;
}

async function verifyOidcJwt(token, { jwksUrl, issuer, audience, jwksKeys = null }) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw _authError('Malformed JWT');
  const [headerB64, payloadB64, sigB64] = parts;
  let header;
  let payload;
  try {
    header = _decodeBase64UrlJson(headerB64);
    payload = _decodeBase64UrlJson(payloadB64);
  } catch (_) {
    throw _authError('Malformed JWT JSON');
  }

  if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object') {
    throw _authError('Malformed JWT payload');
  }
  if (header.alg !== 'RS256') throw _authError(`Unsupported JWT alg: ${header.alg}`);
  if (header.typ && !['JWT', 'at+jwt'].includes(String(header.typ))) {
    throw _authError(`Unsupported JWT typ: ${header.typ}`);
  }

  let keys = Array.isArray(jwksKeys) ? jwksKeys : await _fetchJwks(jwksUrl);
  let jwk = _selectJwk(keys, header);
  // Handle Cognito / OIDC key rotation cleanly by forcing one JWKS refresh on kid miss
  if (!jwk && !Array.isArray(jwksKeys) && jwksUrl && header.kid) {
    keys = await _fetchJwks(jwksUrl, { forceRefresh: true });
    jwk = _selectJwk(keys, header);
  }
  if (!jwk) throw _authError('Matching JWKS key not found');

  const keyObj = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const sigPadded = sigB64.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((sigB64.length + 3) % 4);
  const sigBuf = Buffer.from(sigPadded, 'base64');
  const valid = crypto.verify('RSA-SHA256', Buffer.from(`${headerB64}.${payloadB64}`), keyObj, sigBuf);
  if (!valid) throw _authError('Invalid JWT signature');

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    throw _authError('JWT missing exp claim');
  }
  if (payload.exp < nowSec - CLOCK_SKEW_SEC) throw _authError('JWT expired');
  if (typeof payload.nbf === 'number' && Number.isFinite(payload.nbf) && payload.nbf > nowSec + CLOCK_SKEW_SEC) {
    throw _authError('JWT not yet valid');
  }
  if (issuer && payload.iss !== issuer) throw _authError('Invalid JWT issuer');
  if (audience) {
    const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud || payload.client_id];
    if (!audList.includes(audience)) throw _authError('Invalid JWT audience');
  }

  return {
    uid: String(payload.sub || payload.user_id || ''),
    email: String(payload.email || '').toLowerCase(),
    emailVerified: payload.email_verified === true,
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
