'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ADM_DIR = path.resolve(__dirname, '../..');
const {
  ENVELOPE_FORMAT,
  parseEncryptionKey,
  isEncryptedEnvelope,
  encryptCrmSecretsDoc,
  decryptCrmSecretsDoc,
  createSecretsCipher,
} = require(path.join(ADM_DIR, 'functions/lib/secrets_crypto'));
const { createFirestoreRepository } = require(path.join(ADM_DIR, 'functions/lib/firestore_repository'));
const { createPostgresRepository } = require(path.join(ADM_DIR, 'functions/lib/postgres_repository'));
const { verifyOidcJwt } = require(path.join(ADM_DIR, 'functions/portable/auth_verifier'));
const { createPortableApp } = require(path.join(ADM_DIR, 'functions/portable/http_app'));

function b64url(input) {
  return Buffer.from(input).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function signRs256Jwt(header, payload, privateKey) {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey);
  return `${h}.${p}.${b64url(sig)}`;
}

async function run() {
  // ── 1. CRM Secrets AES-256-GCM Envelope Encryption ──────────────────
  const keyBuf = crypto.randomBytes(32);
  const keyB64 = keyBuf.toString('base64');
  const keyHex = keyBuf.toString('hex');

  assert.strictEqual(parseEncryptionKey(''), null);
  assert.strictEqual(parseEncryptionKey('REPLACE_ME'), null);
  assert.ok(parseEncryptionKey(keyB64).equals(keyBuf), 'base64 32-byte key parsed');
  assert.ok(parseEncryptionKey(keyHex).equals(keyBuf), 'hex 32-byte key parsed');
  assert.throws(() => parseEncryptionKey('too-short'), /CRM_ENCRYPTION_KEY/);

  const sampleSecrets = { hubspot: { apiKey: 'pat-na1-secret-123' }, updatedAt: '2026-12-09T00:00:00Z' };
  const enc1 = encryptCrmSecretsDoc(sampleSecrets, { key: keyBuf, uid: 'uid_alice' });
  const enc2 = encryptCrmSecretsDoc(sampleSecrets, { key: keyBuf, uid: 'uid_alice' });

  assert.strictEqual(enc1.__enc, ENVELOPE_FORMAT);
  assert.strictEqual(isEncryptedEnvelope(enc1), true);
  assert.notStrictEqual(enc1.iv, enc2.iv, 'fresh IV per encryption');
  assert.notStrictEqual(enc1.ct, enc2.ct, 'non-deterministic ciphertext');
  assert.ok(!JSON.stringify(enc1).includes('pat-na1-secret-123'), 'plaintext must not leak into envelope');

  const dec = decryptCrmSecretsDoc(enc1, { key: keyBuf, uid: 'uid_alice' });
  assert.deepStrictEqual(dec, sampleSecrets, 'decrypted secrets match original');

  // Cross-UID AAD binding prevents ciphertext copy between users
  assert.throws(
    () => decryptCrmSecretsDoc(enc1, { key: keyBuf, uid: 'uid_bob' }),
    'must reject ciphertext copied to different uid'
  );

  // Tamper detection
  const tampered = { ...enc1, ct: enc1.ct.slice(0, -2) + (enc1.ct.endsWith('AA') ? 'BB' : 'AA') };
  assert.throws(
    () => decryptCrmSecretsDoc(tampered, { key: keyBuf, uid: 'uid_alice' }),
    'must reject tampered ciphertext'
  );

  // Legacy plaintext passthrough when reading pre-encryption docs
  assert.deepStrictEqual(
    decryptCrmSecretsDoc(sampleSecrets, { key: keyBuf, uid: 'uid_alice' }),
    sampleSecrets,
    'legacy plaintext docs remain readable'
  );

  // Fail-closed when CRM_ENCRYPTION_REQUIRED=true and key missing
  const requiredCipher = createSecretsCipher({ CRM_ENCRYPTION_REQUIRED: 'true' });
  assert.throws(() => requiredCipher.encrypt(sampleSecrets, 'uid_alice'), /CRM_ENCRYPTION_KEY is required/);

  // Firestore repository round-trip with encryption
  const fsStore = new Map();
  const mockDb = {
    collection: (col) => ({
      doc: (id) => ({
        get: async () => {
          const k = `${col}/${id}`;
          return { exists: fsStore.has(k), data: () => fsStore.get(k) };
        },
        set: async (val) => { fsStore.set(`${col}/${id}`, val); },
        delete: async () => { fsStore.delete(`${col}/${id}`); },
        collection: (sub) => ({
          doc: (sid) => ({
            get: async () => ({ exists: false, data: () => null }),
            delete: async () => {},
          }),
        }),
      }),
    }),
  };
  const fsRepo = createFirestoreRepository(mockDb, { env: { CRM_ENCRYPTION_KEY: keyB64 } });
  await fsRepo.saveUserCrmSecrets('uid_fs_1', sampleSecrets);
  const storedFs = fsStore.get('crm_secrets/uid_fs_1');
  assert.strictEqual(isEncryptedEnvelope(storedFs), true, 'Firestore stores encrypted envelope');
  assert.deepStrictEqual(await fsRepo.loadUserCrmSecrets('uid_fs_1'), sampleSecrets, 'Firestore decrypts cleanly');

  // Postgres repository round-trip with encryption
  const pgStore = new Map();
  const mockPg = {
    query: async (sql, params) => {
      if (sql.includes('INSERT INTO crm_secrets')) {
        pgStore.set(params[0], JSON.parse(params[1]));
        return { rows: [] };
      }
      if (sql.includes('SELECT secrets FROM crm_secrets')) {
        const val = pgStore.get(params[0]);
        return { rows: val ? [{ secrets: val }] : [] };
      }
      return { rows: [] };
    },
  };
  const pgRepo = createPostgresRepository(mockPg, { env: { CRM_ENCRYPTION_KEY: keyHex } });
  await pgRepo.saveUserCrmSecrets('uid_pg_1', sampleSecrets);
  const storedPg = pgStore.get('uid_pg_1');
  assert.strictEqual(isEncryptedEnvelope(storedPg), true, 'Postgres stores encrypted envelope');
  assert.deepStrictEqual(await pgRepo.loadUserCrmSecrets('uid_pg_1'), sampleSecrets, 'Postgres decrypts cleanly');
  console.log('PASS: CRM secrets AES-256-GCM encryption + AAD binding + Firestore/Postgres round-trip');

  // ── 2. OIDC / Cognito JWT Hardening ─────────────────────────────────
  const { publicKey: pub1, privateKey: priv1 } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const { publicKey: pub2 } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk1 = { ...pub1.export({ format: 'jwk' }), kid: 'key-1', use: 'sig', alg: 'RS256' };
  const jwk2 = { ...pub2.export({ format: 'jwk' }), kid: 'key-2', use: 'sig', alg: 'RS256' };
  const nowSec = Math.floor(Date.now() / 1000);

  const goodToken = signRs256Jwt(
    { alg: 'RS256', typ: 'JWT', kid: 'key-1' },
    { sub: 'cognito-user-1', email: 'agent@clickcontacts.com', email_verified: true, iss: 'https://issuer.test', aud: 'cc-client', exp: nowSec + 300, nbf: nowSec - 10 },
    priv1
  );
  const verified = await verifyOidcJwt(goodToken, {
    issuer: 'https://issuer.test',
    audience: 'cc-client',
    jwksKeys: [jwk1, jwk2],
  });
  assert.strictEqual(verified.uid, 'cognito-user-1');
  assert.strictEqual(verified.email, 'agent@clickcontacts.com');
  assert.strictEqual(verified.emailVerified, true);

  // Missing exp must be rejected
  const noExpToken = signRs256Jwt(
    { alg: 'RS256', kid: 'key-1' },
    { sub: 'u1', email: 'a@b.com', iss: 'https://issuer.test', aud: 'cc-client' },
    priv1
  );
  await assert.rejects(
    () => verifyOidcJwt(noExpToken, { issuer: 'https://issuer.test', audience: 'cc-client', jwksKeys: [jwk1] }),
    /missing exp/i
  );

  // Future nbf must be rejected
  const futureNbfToken = signRs256Jwt(
    { alg: 'RS256', kid: 'key-1' },
    { sub: 'u1', exp: nowSec + 600, nbf: nowSec + 120 },
    priv1
  );
  await assert.rejects(
    () => verifyOidcJwt(futureNbfToken, { jwksKeys: [jwk1] }),
    /not yet valid/i
  );

  // Omitted kid rejected when multiple keys exist
  const noKidToken = signRs256Jwt(
    { alg: 'RS256' },
    { sub: 'u1', exp: nowSec + 300 },
    priv1
  );
  await assert.rejects(
    () => verifyOidcJwt(noKidToken, { jwksKeys: [jwk1, jwk2] }),
    /Matching JWKS key not found/i
  );

  // alg=none rejected
  const algNoneToken = `${b64url(JSON.stringify({ alg: 'none' }))}.${b64url(JSON.stringify({ sub: 'u1', exp: nowSec + 300 }))}.`;
  await assert.rejects(
    () => verifyOidcJwt(algNoneToken, { jwksKeys: [jwk1] }),
    /Unsupported JWT alg/i
  );
  console.log('PASS: OIDC/Cognito JWT verifier enforces exp, nbf, kid disambiguation, and RS256');

  // ── 3. Portable HTTP App Security Headers & Strict CORS ─────────────
  const app = createPortableApp({
    repo: {},
    verifyBearerToken: async () => ({ uid: 'u1', email: 'u1@example.com' }),
  });

  const evilOriginRes = await app.handleRequest({
    method: 'GET',
    path: '/health',
    headers: { origin: 'https://evil.example' },
  });
  assert.strictEqual(evilOriginRes.status, 200);
  assert.strictEqual(evilOriginRes.headers['Access-Control-Allow-Origin'], undefined, 'disallowed origin must not receive ACAO');
  assert.strictEqual(evilOriginRes.headers['X-Content-Type-Options'], 'nosniff');
  assert.strictEqual(evilOriginRes.headers['X-Frame-Options'], 'DENY');
  assert.strictEqual(evilOriginRes.headers['Cache-Control'], 'no-store');
  assert.ok(String(evilOriginRes.headers['Strict-Transport-Security']).includes('max-age=31536000'));

  const goodOriginRes = await app.handleRequest({
    method: 'GET',
    path: '/health',
    headers: { origin: 'https://clickcontacts.com' },
  });
  assert.strictEqual(goodOriginRes.headers['Access-Control-Allow-Origin'], 'https://clickcontacts.com');
  console.log('PASS: Portable HTTP app sets strict API security headers and rejects disallowed CORS origins');

  // ── 4. Container & Rules Static Security Assertions ─────────────────
  const dockerfile = fs.readFileSync(path.join(ADM_DIR, 'functions/portable/Dockerfile'), 'utf8');
  assert.ok(dockerfile.includes('USER node'), 'Dockerfile must run as non-root USER node');
  assert.ok(dockerfile.includes('HEALTHCHECK'), 'Dockerfile must define HEALTHCHECK');
  assert.ok(dockerfile.includes('NODE_ENV=production'), 'Dockerfile must set NODE_ENV=production');

  const dockerignore = fs.readFileSync(path.join(ADM_DIR, 'functions/.dockerignore'), 'utf8');
  assert.ok(dockerignore.includes('.env'), '.dockerignore must exclude .env');
  assert.ok(dockerignore.includes('serviceAccount'), '.dockerignore must exclude serviceAccount keys');

  const rules = fs.readFileSync(path.join(ADM_DIR, 'firestore.rules'), 'utf8');
  assert.ok(rules.includes('email_verified == true'), 'firestore.rules isOperator must require email_verified == true');
  assert.ok(rules.includes('match /advisor_pool_pending/'), 'firestore.rules must include advisor_pool_pending rule');
  assert.ok(
    /!\('masterLeadId' in (?:data|request\.resource\.data)\)/.test(rules),
    'lead_assignments create must forbid masterLeadId'
  );
  assert.ok(!/match\s+\/advisor_pool\/\{uid\}[\s\S]{0,250}allow\s+write\s*:/.test(rules), 'advisor_pool must not grant unrestricted allow write');
  assert.ok(/match\s+\/sentinel_findings\/\{docId\}[\s\S]{0,120}isOperator\(\)/.test(rules), 'sentinel_findings must be operator-only');
  console.log('PASS: Dockerfile, .dockerignore, and firestore.rules security invariants verified');
}

run().catch((err) => {
  console.error('FAIL verify_security_hardening:', err);
  process.exit(1);
});
