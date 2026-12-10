'use strict';

const assert = require('assert');
const path = require('path');

const ADM_DIR = path.resolve(__dirname, '../..');
const { resolveDailyLimit, utcDayBucket } = require(path.join(ADM_DIR, 'functions/lib/rate_limiter.js'));
const { createFirestoreRepository } = require(path.join(ADM_DIR, 'functions/lib/firestore_repository.js'));
const { createPostgresRepository } = require(path.join(ADM_DIR, 'functions/lib/postgres_repository.js'));
const { createPortableApp } = require(path.join(ADM_DIR, 'functions/portable/http_app.js'));

function createMockDb() {
  const store = new Map();
  let seq = 1;
  const col = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  };
  const docRef = (colName, id) => ({
    id,
    async get() {
      const v = col(colName).get(id);
      return { id, exists: v !== undefined, data: () => (v ? { ...v } : undefined), ref: docRef(colName, id) };
    },
    async set(data, opts) {
      const prev = opts?.merge ? (col(colName).get(id) || {}) : {};
      col(colName).set(id, { ...prev, ...data });
    },
    async update(patch) {
      const prev = col(colName).get(id) || {};
      col(colName).set(id, { ...prev, ...patch });
    },
  });
  return {
    _store: store,
    collection(name) {
      return {
        doc: (id) => docRef(name, id),
        async add(data) {
          const id = `${name}_${seq++}`;
          col(name).set(id, { ...data });
          return { id };
        },
        where(f, op, v) {
          const filters = [[f, op, v]];
          return {
            where(f2, op2, v2) { filters.push([f2, op2, v2]); return this; },
            limit() { return this; },
            async get() {
              const docs = [...col(name).entries()]
                .filter(([, d]) => filters.every(([k, o, val]) => o === '==' && d[k] === val))
                .map(([id, d]) => ({ id, exists: true, data: () => ({ ...d }), ref: docRef(name, id) }));
              return { empty: docs.length === 0, size: docs.length, docs };
            },
          };
        },
      };
    },
    async runTransaction(fn) {
      return fn({ get: (r) => r.get(), set: (r, d, o) => r.set(d, o), update: (r, p) => r.update(p) });
    },
  };
}

async function testRateLimitingAndSeatGate() {
  // 1. Verify daily limit tiers (standard vs demo vs operator vs env override)
  assert.strictEqual(resolveDailyLimit('gemini_extract', { isOperator: false, email: 'agent@firm.com' }), 60);
  assert.strictEqual(resolveDailyLimit('gemini_extract', { isOperator: false, email: 'demo@clickcontacts.com' }), 15);
  assert.strictEqual(resolveDailyLimit('gemini_extract', { isOperator: true, email: 'kprum1@gmail.com' }), 500);
  assert.strictEqual(resolveDailyLimit('gemini_ad_copy', { isOperator: false, email: 'agent@firm.com', env: { RATE_LIMIT_GEMINI_AD_COPY_DAY: '2' } }), 2);

  // 2. Firestore rate limiter + HTTP 429 enforcement + canceled seat block
  const db = createMockDb();
  await db.collection('advisor_pool').doc('u_active').set({ uid: 'u_active', email: 'active@brokerage.com', subscriptionStatus: 'active' });
  await db.collection('advisor_pool').doc('u_canceled').set({ uid: 'u_canceled', email: 'canceled@brokerage.com', subscriptionStatus: 'canceled' });
  await db.collection('lead_assignments').doc('asgn_1').set({ ownerUid: 'u_active', masterLeadId: 'ml_1', status: 'new' });

  const fsRepo = createFirestoreRepository(db);
  const origFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ headlines: ['H1'], descriptions: ['D1'], keywords: ['wayzata'] }) }] } }],
    }),
  });

  try {
    const app = createPortableApp({
      repo: fsRepo,
      verifyBearerToken: async (h) => {
        if (h === 'Bearer active') return { uid: 'u_active', email: 'active@brokerage.com' };
        if (h === 'Bearer canceled') return { uid: 'u_canceled', email: 'canceled@brokerage.com' };
        throw new Error('Unauthorized');
      },
      env: {
        GEMINI_API_KEY: 'AIzaTestLiveKey1234567890',
        RATE_LIMIT_GEMINI_AD_COPY_DAY: '2',
      },
    });

    // Canceled subscriber MUST be blocked with 403 on paid endpoints
    const blockedRes = await app.handleRequest({
      method: 'POST',
      path: '/v1/google/ad-copy',
      headers: { authorization: 'Bearer canceled' },
      rawBody: JSON.stringify({ targetCity: 'Wayzata', targetState: 'MN' }),
    });
    assert.strictEqual(blockedRes.status, 403, 'Canceled subscription must be blocked from paid endpoints');
    assert.ok(JSON.parse(blockedRes.body).error.toLowerCase().includes('paused'));

    // Canceled subscriber MUST also be blocked from Click Contracts outbound handoff push
    const blockedHandoff = await app.handleRequest({
      method: 'POST',
      path: '/v1/click-contracts/handoff',
      headers: { authorization: 'Bearer canceled' },
      rawBody: JSON.stringify({ handoff: { id: 'cc_blocked', name: 'Paused Test' } }),
    });
    assert.strictEqual(blockedHandoff.status, 403, 'Canceled subscription must be blocked from outbound Click Contracts push');

    // Active subscriber gets 2 allowed requests, 3rd hits HTTP 429 (resource-exhausted)
    const r1 = await app.handleRequest({
      method: 'POST',
      path: '/v1/google/ad-copy',
      headers: { authorization: 'Bearer active' },
      rawBody: JSON.stringify({ targetCity: 'Wayzata', targetState: 'MN' }),
    });
    assert.strictEqual(r1.status, 200);
    const r2 = await app.handleRequest({
      method: 'POST',
      path: '/v1/google/ad-copy',
      headers: { authorization: 'Bearer active' },
      rawBody: JSON.stringify({ targetCity: 'Wayzata', targetState: 'MN' }),
    });
    assert.strictEqual(r2.status, 200);
    const r3 = await app.handleRequest({
      method: 'POST',
      path: '/v1/google/ad-copy',
      headers: { authorization: 'Bearer active' },
      rawBody: JSON.stringify({ targetCity: 'Wayzata', targetState: 'MN' }),
    });
    assert.strictEqual(r3.status, 429, '3rd request must fail with HTTP 429 Too Many Requests');

    // 3. TCPA / DNC Suppression endpoint + cross-tenant guard
    const badCrossSup = await app.handleRequest({
      method: 'POST',
      path: '/v1/suppression',
      headers: { authorization: 'Bearer active' },
      rawBody: JSON.stringify({ masterLeadId: 'ml_someone_else', phone: '6125550100' }),
    });
    assert.strictEqual(badCrossSup.status, 403, 'Cannot suppress unassigned masterLeadId');

    const supRes = await app.handleRequest({
      method: 'POST',
      path: '/v1/suppression',
      headers: { authorization: 'Bearer active' },
      rawBody: JSON.stringify({ masterLeadId: 'ml_1', assignmentId: 'asgn_1', phone: '(612) 555-0148', email: 'Owner@Example.com', reason: 'tcpa_opt_out' }),
    });
    assert.strictEqual(supRes.status, 200);
    const supBody = JSON.parse(supRes.body);
    assert.strictEqual(supBody.suppression.phone, '6125550148');
    assert.strictEqual(supBody.suppression.email, 'owner@example.com');
    assert.strictEqual(db._store.get('lead_assignments').get('asgn_1').status, 'Do Not Contact');

    const listRes = await app.handleRequest({
      method: 'GET',
      path: '/v1/suppression',
      headers: { authorization: 'Bearer active' },
    });
    assert.strictEqual(listRes.status, 200);
    assert.strictEqual(JSON.parse(listRes.body).count, 1);

    // 4. PostgresRepository consumeRateLimit & suppression parity
    const counts = new Map();
    const pgSup = [];
    const mockPgPool = {
      async query(sql, params) {
        if (sql.includes('INSERT INTO rate_limit_counters')) {
          const key = `${params[0]}:${params[1]}:${params[2]}`;
          const lim = params[3];
          const cur = counts.get(key) || 0;
          if (cur >= lim) return { rows: [] };
          counts.set(key, cur + 1);
          return { rows: [{ count: cur + 1 }] };
        }
        if (sql.includes('INSERT INTO suppression_registry')) {
          pgSup.push({ id: params[0], owner_uid: params[1], phone: params[5], email: params[6], reason: params[7] });
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('SELECT * FROM suppression_registry')) {
          return { rows: pgSup.filter(r => r.owner_uid === params[0]) };
        }
        return { rows: [], rowCount: 0 };
      },
    };
    const pgRepo = createPostgresRepository(mockPgPool);
    const bucket = utcDayBucket();
    assert.strictEqual((await pgRepo.consumeRateLimit({ uid: 'u1', action: 'street_view', bucket, limit: 2 })).allowed, true);
    assert.strictEqual((await pgRepo.consumeRateLimit({ uid: 'u1', action: 'street_view', bucket, limit: 2 })).allowed, true);
    assert.strictEqual((await pgRepo.consumeRateLimit({ uid: 'u1', action: 'street_view', bucket, limit: 2 })).allowed, false);
    await pgRepo.addSuppressionEntry({ callerUid: 'u1', callerEmail: 'a@b.com', data: { phone: '952-555-0199', reason: 'dnc' } });
    assert.strictEqual((await pgRepo.listSuppressionEntries({ callerUid: 'u1' })).length, 1);

    console.log('PASS: Gate 1 launch controls (per-user rate limits HTTP 429, canceled-seat gate 403, TCPA/DNC suppression Firestore+Postgres) (10/10)');
  } finally {
    global.fetch = origFetch;
  }
}

testRateLimitingAndSeatGate().catch(err => {
  console.error('GATE 1 LAUNCH CONTROLS TEST FAILURE:', err);
  process.exit(1);
});
