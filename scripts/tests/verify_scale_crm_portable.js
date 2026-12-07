'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs     = require('fs');
const path   = require('path');
const vm     = require('vm');

const ADM_DIR = process.env.ADM_DIR || path.resolve(__dirname, '../..');
const CC_DIR  = process.env.CC_DIR  || path.resolve(__dirname, '../../../ClickContacts');
const HAS_CC_REPO = fs.existsSync(path.join(CC_DIR, 'index.html'));

const crm            = require(path.join(ADM_DIR, 'functions/crm.js'));
const repoMod        = require(path.join(ADM_DIR, 'functions/lib/firestore_repository.js'));
const authVerifier   = require(path.join(ADM_DIR, 'functions/portable/auth_verifier.js'));
const { createPortableApp } = require(path.join(ADM_DIR, 'functions/portable/http_app.js'));

async function testExpandedCrmAdapters() {
  const norm = crm.normalizeLeadPayload({
    id: 'm1',
    firstName: 'Maya',
    lastName: 'Lindqvist',
    email: 'maya@example.com',
    phone: '9525550142',
    propertyAddress: '1840 Ferndale Rd W',
    city: 'Wayzata',
    state: 'MN',
    zip: '55391',
    homeValue: 2150000,
    coOwner: 'Henrik Lindqvist',
    propertyPid: '18-117-23-12-0041',
    dealSide: 'Listing',
    enrichment: { contactConfidence: 'high', enrichmentSources: ['pdl'] },
    attribution: { gclid: 'GCLID_99', utm_campaign: 'lake_mtka' },
  });
  assert.strictEqual(norm.schemaVersion, 'clickcontacts.lead.v1');
  assert.strictEqual(norm.property.parcelId, '18-117-23-12-0041');
  assert.strictEqual(norm.enrichment.contactConfidence, 'high');
  assert.strictEqual(norm.attribution.gclid, 'GCLID_99');

  const origFetch = global.fetch;

  // GoHighLevel
  global.fetch = async (url, init) => {
    assert.ok(url.includes('services.leadconnectorhq.com/contacts/upsert'));
    assert.strictEqual(init.headers.Version, '2021-07-28');
    assert.strictEqual(init.headers.Authorization, 'Bearer pit-test');
    const body = JSON.parse(init.body);
    assert.strictEqual(body.locationId, 'loc_123');
    return { ok: true, status: 200, json: async () => ({ contact: { id: 'ghl_1' } }) };
  };
  const ghl = await crm.CRM_DISPATCH.gohighlevel(norm, { accessToken: 'pit-test', locationId: 'loc_123' });
  assert.strictEqual(ghl.remoteId, 'ghl_1');

  // kvCORE
  global.fetch = async (url, init) => {
    assert.ok(url.includes('api.kvcore.com/v2/public/contacts'));
    assert.strictEqual(init.headers.Authorization, 'Bearer kv-tok');
    const body = JSON.parse(init.body);
    assert.strictEqual(body.cell_phone, '9525550142');
    return { ok: true, status: 201, json: async () => ({ id: 'kv_1' }) };
  };
  const kv = await crm.CRM_DISPATCH.kvcore(norm, { apiToken: 'kv-tok' });
  assert.strictEqual(kv.remoteId, 'kv_1');

  // Lofty
  global.fetch = async (url, init) => {
    assert.ok(url.includes('api.lofty.com/v1.0/leads'));
    assert.strictEqual(init.headers.Authorization, 'token lofty-key');
    return { ok: true, status: 201, json: async () => ({ leadId: 'lfy_1' }) };
  };
  const lfy = await crm.CRM_DISPATCH.lofty(norm, { apiKey: 'lofty-key' });
  assert.strictEqual(lfy.remoteId, 'lfy_1');

  // Pipedrive
  global.fetch = async (url, init) => {
    assert.ok(url.includes('api.pipedrive.com/v1/persons'));
    assert.strictEqual(init.headers['x-api-token'], 'pd-tok');
    return { ok: true, status: 201, json: async () => ({ success: true, data: { id: 444 } }) };
  };
  const pd = await crm.CRM_DISPATCH.pipedrive(norm, { apiToken: 'pd-tok' });
  assert.strictEqual(pd.remoteId, 444);

  const summary = crm.sanitizeCrmDocSummary({
    gohighlevel: { accessToken: 'pit-123456', locationId: 'loc_123' },
    kvcore: { apiToken: 'kv-abcdef' },
    lofty: { apiKey: 'lf-xyz987' },
    pipedrive: { apiToken: 'pd-token42' },
  });
  assert.strictEqual(summary.gohighlevel.configured, true);
  assert.strictEqual(summary.gohighlevel.locationId, 'loc_123');
  assert.strictEqual(summary.kvcore.preview, '••••••cdef');
  assert.strictEqual(summary.lofty.preview, '••••••z987');
  assert.strictEqual(summary.pipedrive.preview, '••••••en42');

  global.fetch = origFetch;
  console.log('PASS: Expanded CRM adapters & v1 schema (5/5)');
}

async function testRepositoryAndPortableApp() {
  // Verify db.getAll batching & countQuery
  let getAllCalls = 0;
  const mockDb = {
    collection: (name) => ({
      doc: (id) => ({ id, col: name }),
    }),
    getAll: async (...refs) => {
      getAllCalls++;
      return refs.map(r => ({ exists: true, id: r.id, data: () => ({ id: r.id, firstName: 'Maya' }) }));
    },
  };
  const map = await repoMod.fetchMasterLeadsMap(mockDb, ['a', 'b', 'c', 'a'], 200);
  assert.strictEqual(getAllCalls, 1, 'fetchMasterLeadsMap must batch into 1 db.getAll call');
  assert.deepStrictEqual(Object.keys(map).sort(), ['a', 'b', 'c']);

  const cnt = await repoMod.countQuery({ count: () => ({ get: async () => ({ data: () => ({ count: 42 }) }) }) });
  assert.strictEqual(cnt, 42);

  // Ephemeral RS256 JWKS sign & verify (AWS Cognito / OIDC simulation)
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
  const signJwt = (payloadObj) => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k1' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url');
    return `${h}.${p}.${sig}`;
  };
  const validJwt = signJwt({
    sub: 'cognito-user-1',
    email: 'kerby@kerbyandcristina.com',
    iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_demo',
    aud: 'click-contacts-web',
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const expiredJwt = signJwt({
    sub: 'cognito-user-1',
    exp: Math.floor(Date.now() / 1000) - 60,
  });

  const verifier = authVerifier.createAuthVerifier({
    env: {
      AUTH_PROVIDER: 'oidc_jwks',
      OIDC_ISSUER: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_demo',
      OIDC_AUDIENCE: 'click-contacts-web',
    },
    jwksKeys: [pubJwk],
  });

  const claims = await verifier(`Bearer ${validJwt}`);
  assert.strictEqual(claims.uid, 'cognito-user-1');
  await assert.rejects(() => verifier(`Bearer ${expiredJwt}`), /expired/i);

  // Portable HTTP app routing + webhook
  const fakeRepo = {
    isOperatorEmail: () => true,
    verifyCallerLeadAccess: async () => {},
    getLeadsForCaller: async () => ({ leads: [{ id: 'L1' }], assignments: [], count: 1 }),
    getMasterLead: async () => null,
    loadUserCrmSecrets: async () => ({ webhook: { webhookUrl: 'https://hooks.zapier.com/hooks/catch/1/2' } }),
    saveUserCrmSecrets: async () => {},
    getClickAnalytics: async () => ({ handoffs: [] }),
    applyClickContractsWebhook: async () => ({ matched: true, updatedRecord: { id: 'cc_1', prospectId: 'p1', stage: 'Closed' } }),
    logAudit: async () => {},
    logFunnelEvent: async () => {},
  };

  const portableApp = createPortableApp({
    repo: fakeRepo,
    verifyBearerToken: verifier,
    env: { AUTH_PROVIDER: 'oidc_jwks', CLICK_CONTRACTS_WEBHOOK_SECRET: 'wh_sec_test' },
  });

  const healthRes = await portableApp.handleRequest({ method: 'GET', path: '/health', headers: { origin: 'https://click-contacts.web.app' } });
  assert.strictEqual(healthRes.status, 200);
  assert.strictEqual(JSON.parse(healthRes.body).authProvider, 'oidc_jwks');

  const unauthRes = await portableApp.handleRequest({ method: 'POST', path: '/v1/leads', headers: {}, rawBody: '{}' });
  assert.strictEqual(unauthRes.status, 401);

  const authLeadsRes = await portableApp.handleRequest({
    method: 'POST',
    path: '/v1/leads',
    headers: { authorization: `Bearer ${validJwt}` },
    rawBody: JSON.stringify({ advisorMode: true, vertical: 'real_estate' }),
  });
  assert.strictEqual(authLeadsRes.status, 200);
  assert.strictEqual(JSON.parse(authLeadsRes.body).count, 1);

  const whPayload = JSON.stringify({ ownerUid: 'u1', handoffId: 'cc_1', stage: 'Closed' });
  const whSig = 'sha256=' + crypto.createHmac('sha256', 'wh_sec_test').update(whPayload).digest('hex');
  const whRes = await portableApp.handleRequest({
    method: 'POST',
    path: '/v1/webhooks/click-contracts',
    headers: { 'x-clickcontracts-signature': whSig },
    rawBody: whPayload,
  });
  assert.strictEqual(whRes.status, 200);
  assert.strictEqual(JSON.parse(whRes.body).handoff.stage, 'Closed');

  console.log('PASS: Repository batching, OIDC JWKS & portable HTTP app (6/6)');
}

async function testClickContactsRestAndCsv() {
  const html = fs.readFileSync(path.join(CC_DIR, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script\s+src="(js\/[^"?]+)(?:\?[^"]*)?"/g)].map(m => m[1]);
  assert.strictEqual(scripts.length, 15);

  const elements = {};
  const makeEl = (id) => {
    const el = {
      _id: id,
      get id() { return this._id; },
      set id(v) { this._id = v; if (v) elements[v] = this; },
      innerHTML: '', textContent: '', innerText: '', value: '', style: {}, dataset: {},
      classList: { _s: new Set(), add(c){this._s.add(c);}, remove(c){this._s.delete(c);}, toggle(c,f){ if(f===undefined){this._s.has(c)?this._s.delete(c):this._s.add(c);} else if(f)this._s.add(c); else this._s.delete(c); }, contains(c){return this._s.has(c);} },
      setAttribute(){}, getAttribute(){return '';}, removeAttribute(){}, addEventListener(){},
      appendChild(child){ if(child&&child.id) elements[child.id]=child; if(child&&child.innerHTML) this.innerHTML+=child.innerHTML; }, remove(){}, querySelectorAll(){return [];}, querySelector(){return null;}, focus(){},
    };
    if (id) elements[id] = el;
    return el;
  };
  ['main-content', 'mobile-topbar', 'toast-container', 'public-shell', 'app-shell', 'mining-status', 'cc-vertical-contacts', 'cc-vertical-analytics'].forEach(makeEl);

  let fetchSeen = null;
  const sandbox = {
    console, Math, Date, JSON, Set, Map, Array, Object, String, Number, Boolean, Promise, RegExp, Error, URL, URLSearchParams,
    encodeURIComponent, decodeURIComponent, parseInt, parseFloat, isFinite, isNaN, setTimeout, clearTimeout,
    requestAnimationFrame: (fn) => { fn(); return 1; },
    fetch: async (url, init) => {
      fetchSeen = { url, init };
      return { ok: true, status: 200, json: async () => ({ ok: true, provider: 'gohighlevel', message: 'Upserted' }) };
    },
    localStorage: { _d: {}, getItem(k){return k in this._d ? this._d[k] : null;}, setItem(k,v){this._d[k]=String(v);}, removeItem(k){delete this._d[k];} },
    sessionStorage: { getItem:()=>null, setItem:()=>{}, removeItem:()=>{} },
    navigator: { userAgent:'Mozilla/5.0', platform:'MacIntel', maxTouchPoints:0, clipboard:{writeText:async()=>{}} },
    document: {
      documentElement:{dataset:{}}, head:{appendChild(){}}, body:makeEl('body'), readyState:'complete',
      getElementById:(id)=>elements[id]||null, createElement:(t)=>makeEl('_tmp_'+t+'_'+Math.random()),
      querySelectorAll:()=>[], querySelector:()=>null, addEventListener:()=>{},
    },
    window: null,
    firebase: {
      initializeApp:()=>{},
      auth:()=>({ onAuthStateChanged:()=>{}, currentUser:{ uid:'u1', email:'demo@clickcontacts.com', getIdToken: async () => 'jwt_123' } }),
      firestore:()=>({ collection:()=>({ doc:()=>({ get:async()=>({exists:false}), set:async()=>{}, update:async()=>{}, collection:()=>({doc:()=>({get:async()=>({exists:false}), set:async()=>{}})}) }), where:()=>({where:()=>({limit:()=>({get:async()=>({empty:true,docs:[]})})}), orderBy:()=>({limit:()=>({get:async()=>({empty:true,docs:[]})})}), limit:()=>({get:async()=>({empty:true,docs:[]})})}), add:async()=>({id:'d1'}) }) }),
      functions:()=>({ httpsCallable:()=>async()=>({data:{}}) }),
    },
  };
  sandbox.firebase.auth.GoogleAuthProvider = function(){};
  sandbox.firebase.firestore.FieldValue = { serverTimestamp:()=>'ts' };
  sandbox.window = sandbox;
  sandbox.window.open = ()=>{};
  sandbox.window.scrollTo = ()=>{};
  sandbox.window.location = { pathname:'/', hash:'', search:'', hostname:'click-contacts.web.app' };
  sandbox.window.addEventListener = ()=>{};

  const ctx = vm.createContext(sandbox);
  for (const rel of scripts) vm.runInContext(fs.readFileSync(path.join(CC_DIR, rel), 'utf8'), ctx, { filename: rel });

  const sample = [{ id: '1', firstName: 'Maya', lastName: 'Lindqvist', email: 'm@e.com', phone: '9525550142', propertyAddress: '1840 Ferndale', city: 'Wayzata', state: 'MN', zip: '55391', dealSide: 'Listing', nicheId: 're-high-equity', niche: 'High Equity', homeValue: 2150000 }];
  assert.ok(ctx.prospectsToFollowUpBossCSV(sample).startsWith('First Name,Last Name,Email,Phone'));
  assert.ok(ctx.prospectsToKvCoreCSV(sample).startsWith('First Name,Last Name,Email,Cell Phone'));
  assert.ok(ctx.prospectsToLoftyCSV(sample).startsWith('First Name,Last Name,Email,Phone,Address'));

  ctx.navigate('settings');
  const settingsHtml = elements['main-content'].innerHTML;
  for (const badgeId of ['crm-badge-gohighlevel', 'crm-badge-kvcore', 'crm-badge-lofty', 'crm-badge-pipedrive']) {
    assert.ok(settingsHtml.includes(badgeId), `Settings must include ${badgeId}`);
  }

  // Test REST mode switching in db.js
  ctx.window.CC_RUNTIME_CONFIG.backend = 'rest';
  ctx.window.CC_RUNTIME_CONFIG.apiBaseUrl = 'https://api.example-aws.com';
  const syncRes = await ctx.pushLeadToCrmProvider('gohighlevel', sample[0], { dealSide: 'Listing' });
  assert.strictEqual(syncRes.provider, 'gohighlevel');
  assert.strictEqual(fetchSeen.url, 'https://api.example-aws.com/v1/crm/sync');
  assert.strictEqual(fetchSeen.init.headers.Authorization, 'Bearer jwt_123');

  console.log('PASS: ClickContacts REST transport & RE CRM CSV/UI (3/3)');
}

(async () => {
  await testExpandedCrmAdapters();
  await testRepositoryAndPortableApp();
  if (HAS_CC_REPO) await testClickContactsRestAndCsv();
  else console.log('SKIP: ClickContacts REST/CSV VM checks (sibling repo not present; covered in ClickContacts CI)');
  console.log('\nALL SCALE, CRM & PORTABILITY TESTS PASSED.');
})().catch(err => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
