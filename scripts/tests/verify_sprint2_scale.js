'use strict';

const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
const vm     = require('vm');

const ADM_DIR = process.env.ADM_DIR || path.resolve(__dirname, '../..');
const CC_DIR  = process.env.CC_DIR  || path.resolve(__dirname, '../../../ClickContacts');
const HAS_CC_REPO = fs.existsSync(path.join(CC_DIR, 'index.html'));

const sharding    = require(path.join(ADM_DIR, 'functions/lib/routing_sharding.js'));
const digestFan   = require(path.join(ADM_DIR, 'functions/lib/digest_dispatcher.js'));
const fsRepoMod   = require(path.join(ADM_DIR, 'functions/lib/firestore_repository.js'));
const pgRepoMod   = require(path.join(ADM_DIR, 'functions/lib/postgres_repository.js'));
const repoFactory = require(path.join(ADM_DIR, 'functions/portable/repository_factory.js'));
const { createPortableApp } = require(path.join(ADM_DIR, 'functions/portable/http_app.js'));

async function testRoutingSharding() {
  assert.deepStrictEqual(sharding.computeServiceStates([]), ['ALL']);
  assert.deepStrictEqual(sharding.computeServiceStates(null), ['ALL']);
  assert.deepStrictEqual(sharding.computeServiceStates(['mn', 'WI', 'mn']), ['MN', 'WI']);
  const fiftyDistinctStates = Array.from({ length: 50 }, (_, i) =>
    String.fromCharCode(65 + Math.floor(i / 26)) + String.fromCharCode(65 + (i % 26))
  );
  assert.deepStrictEqual(sharding.computeServiceStates(fiftyDistinctStates), ['ALL']);

  const states = sharding.extractQueueLeadStates({
    a: { state: 'mn' },
    b: { state: 'WI' },
    c: { state: 'mn' },
  });
  assert.deepStrictEqual(states, ['MN', 'WI']);

  // Verify sharded query filters via array-contains-any including 'ALL'
  let seenQueries = [];
  const mockDb = {
    collection: (name) => ({
      doc: () => ({ get: async () => ({ exists: true, data: () => ({ serviceStatesBackfilled: true }) }) }),
      where: (field, op, val) => {
        const chain = {
          clauses: [[field, op, val]],
          where(f2, o2, v2) { this.clauses.push([f2, o2, v2]); return this; },
          select() { return this; },
          async get() {
            seenQueries.push(this.clauses);
            return {
              docs: [
                { id: 'u_mn', data: () => ({ licensedStates: ['MN'], serviceStates: ['MN'], vertical: 'real_estate' }) },
                { id: 'u_wi', data: () => ({ licensedStates: ['WI'], serviceStates: ['WI'], vertical: 'real_estate' }) },
                { id: 'u_all', data: () => ({ licensedStates: [], serviceStates: ['ALL'], vertical: 'real_estate' }) },
              ],
            };
          },
        };
        return chain;
      },
    }),
  };

  const ctx = await sharding.queryShardedAdvisorPool(mockDb, ['MN', 'AZ']);
  assert.strictEqual(ctx.shardedQueryUsed, true);
  assert.ok(seenQueries.some(q => q.some(c => c[0] === 'serviceStates' && c[1] === 'array-contains-any' && c[2].includes('MN') && c[2].includes('ALL'))));

  const mnCands = sharding.getCandidateAdvisorsForLead(ctx, 'MN').map(c => c.uid).sort();
  assert.deepStrictEqual(mnCands, ['u_all', 'u_mn'], 'WI-only realtor must be excluded from MN shard');

  // Verify index fallback safety when shard query fails
  const fallbackDb = {
    collection: () => ({
      doc: () => ({ get: async () => ({ exists: true, data: () => ({ serviceStatesBackfilled: true }) }) }),
      where(f, o, v) {
        const c = {
          hasShardClause: false,
          where(f2) { if (f2 === 'serviceStates') this.hasShardClause = true; return this; },
          select() { return this; },
          async get() {
            if (this.hasShardClause) throw new Error('FAILED_PRECONDITION: index building');
            return { docs: [{ id: 'u_fallback', data: () => ({ licensedStates: [], vertical: 'real_estate' }) }] };
          },
        };
        return c;
      },
    }),
  };
  const fbRes = await sharding.queryShardedAdvisorPool(fallbackDb, ['MN']);
  assert.strictEqual(fbRes.shardedQueryUsed, false);
  assert.strictEqual(fbRes.poolDocs[0].uid, 'u_fallback');

  console.log('PASS: Advisor pool geographic sharding & safe fallback (6/6)');
}

async function testDigestFanOut() {
  const uids = Array.from({ length: 125 }, (_, i) => `uid_${i}`);
  const batches = digestFan.planDigestBatches(uids, 50);
  assert.deepStrictEqual(batches.map(b => b.length), [50, 50, 25]);

  const body = JSON.stringify({ runId: 'r1', uids: ['u1'] });
  const sig = digestFan.computeDigestWorkerSignature(body, 'worker_secret_123');
  assert.strictEqual(digestFan.verifyDigestWorkerSignature(body, sig, 'worker_secret_123'), true);
  assert.strictEqual(digestFan.verifyDigestWorkerSignature(body, sig, 'wrong_secret'), false);
  assert.strictEqual(digestFan.verifyDigestWorkerSignature(body + ' ', sig, 'worker_secret_123'), false);

  // Cloud Tasks enqueue test
  const taskPosts = [];
  const ctRes = await digestFan.dispatchDigestBatches({
    runId: 'run_ct',
    uids: Array.from({ length: 75 }, (_, i) => `u_${i}`),
    byAdvisor: {},
    dateStr: 'Dec 6, 2026',
    since: '2026-12-05T00:00:00.000Z',
    env: {
      DIGEST_FANOUT_MODE: 'cloud_tasks',
      DIGEST_BATCH_SIZE: '50',
      CLOUD_TASKS_QUEUE_PATH: 'projects/theaumengine/locations/us-central1/queues/daily-digest',
      DIGEST_WORKER_URL: 'https://processdailydigestbatch-ghuqkvdjfq-uc.a.run.app',
      DIGEST_WORKER_SECRET: 'worker_secret_123',
      CLOUD_TASKS_SERVICE_ACCOUNT_EMAIL: 'sa@theaumengine.iam.gserviceaccount.com',
    },
    getGoogleAccessToken: async () => 'adc_tok_123',
    fetchImpl: async (url, init) => {
      taskPosts.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({ name: 'task_1' }) };
    },
  });
  assert.strictEqual(ctRes.mode, 'cloud_tasks');
  assert.strictEqual(ctRes.queuedBatches, 2);
  assert.ok(taskPosts[0].url.includes('cloudtasks.googleapis.com/v2/projects/theaumengine'));
  assert.ok(taskPosts[0].body.task.httpRequest.headers['X-Digest-Worker-Signature'].startsWith('sha256='));

  // AWS SQS SigV4 enqueue test
  const sqsPosts = [];
  const sqsRes = await digestFan.dispatchDigestBatches({
    runId: 'run_sqs',
    uids: Array.from({ length: 75 }, (_, i) => `u_${i}`),
    byAdvisor: {},
    dateStr: 'Dec 6, 2026',
    since: '2026-12-05T00:00:00.000Z',
    env: {
      DIGEST_FANOUT_MODE: 'sqs',
      DIGEST_BATCH_SIZE: '50',
      AWS_SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123456789012/click-digest',
      AWS_REGION: 'us-east-1',
      AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
      AWS_SECRET_ACCESS_KEY: 'secretExample',
    },
    fetchImpl: async (url, init) => {
      sqsPosts.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => ({ Successful: [] }) };
    },
  });
  assert.strictEqual(sqsRes.mode, 'sqs');
  assert.strictEqual(sqsRes.queuedBatches, 2);
  assert.ok(sqsPosts[0].headers.Authorization.startsWith('AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/'));
  assert.strictEqual(sqsPosts[0].body.Entries.length, 2);

  // Portable internal digest batch route auth test
  const app = createPortableApp({
    repo: { isOperatorEmail: () => true },
    verifyBearerToken: async () => ({ uid: 'op', email: 'kprum1@gmail.com' }),
    digestBatchHandler: async (b) => ({ processed: (b.uids || []).length }),
    env: { DIGEST_WORKER_SECRET: 'worker_secret_123' },
  });
  const badDigestReq = await app.handleRequest({
    method: 'POST',
    path: '/v1/internal/digest-batch',
    headers: { 'x-digest-worker-signature': 'sha256=' + '0'.repeat(64) },
    rawBody: body,
  });
  assert.strictEqual(badDigestReq.status, 401);
  const okDigestReq = await app.handleRequest({
    method: 'POST',
    path: '/v1/internal/digest-batch',
    headers: { 'x-digest-worker-signature': sig },
    rawBody: body,
  });
  assert.strictEqual(okDigestReq.status, 200);
  assert.strictEqual(JSON.parse(okDigestReq.body).processed, 1);

  console.log('PASS: Digest fan-out (Cloud Tasks, AWS SQS SigV4, HMAC worker) (6/6)');
}

async function testSearchAndPostgresParity() {
  // 1. Firestore searchMasterLeads RBAC + operator pagination
  const leadsFixture = [
    { id: 'L1', firstName: 'Maya', lastName: 'Lindqvist', city: 'Wayzata', state: 'MN', phone: '6125550148', email: 'maya@example.com', vertical: 'real_estate', homeValue: 2150000 },
    { id: 'L2', firstName: 'Other', lastName: 'Unassigned', city: 'Wayzata', state: 'MN', phone: '6125559999', vertical: 'real_estate', homeValue: 1800000 },
    { id: 'demo_lead_66', firstName: 'Nadia', lastName: 'Hayes', company: 'Hayes Advisory Demo Holdings', city: 'Wayzata', state: 'MN', phone: '6125559999', vertical: 'real_estate', homeValue: 0 },
  ];
  const mockFsDb = {
    collection: (col) => {
      if (col === 'lead_assignments') {
        return {
          where: () => ({
            where: () => ({
              limit: () => ({
                get: async () => ({
                  empty: false,
                  docs: [{ id: 'a1', data: () => ({ masterLeadId: 'L1', ownerUid: 'realtor_1', ownershipStatus: 'active' }) }],
                }),
              }),
            }),
          }),
        };
      }
      if (col === 'master_leads') {
        return {
          doc: (id) => ({ id }),
          where() { return this; },
          select() { return this; },
          limit() { return this; },
          async get() {
            return { docs: leadsFixture.map(l => ({ id: l.id, data: () => l })) };
          },
        };
      }
      return { doc: () => ({ id: 'x' }) };
    },
    getAll: async (...refs) => refs.map(r => {
      const found = leadsFixture.find(l => l.id === r.id);
      return found ? { exists: true, id: found.id, data: () => found } : { exists: false, id: r.id };
    }),
  };

  const fsRepo = fsRepoMod.createFirestoreRepository(mockFsDb);
  const realtorSearch = await fsRepo.searchMasterLeads({
    callerUid: 'realtor_1',
    callerEmail: 'agent@brokerage.com',
    query: 'Wayzata',
    vertical: 'real_estate',
  });
  assert.deepStrictEqual(realtorSearch.leads.map(l => l.id), ['L1'], 'Non-operator search MUST NOT leak unassigned L2');
  assert.strictEqual(realtorSearch.scope, 'assigned');

  const opSearch = await fsRepo.searchMasterLeads({
    callerUid: 'op_1',
    callerEmail: 'kprum1@gmail.com',
    query: '5559999',
    vertical: 'real_estate',
  });
  assert.deepStrictEqual(opSearch.leads.map(l => l.id), ['L2'], 'Digit-normalized search must find L2 across phones and exclude synthetic demo_lead_*');
  assert.strictEqual(opSearch.scope, 'operator');

  const opPool = await fsRepo.getLeadsForCaller({
    callerUid: 'op_1',
    callerEmail: 'kprum1@gmail.com',
    advisorMode: true,
    vertical: 'real_estate',
  });
  assert.ok(!opPool.leads.some(l => l.id === 'demo_lead_66'), 'Operator real_estate pool must exclude demo_lead_* / Advisory Demo Holdings');

  // 2. Postgres repository parity & SQL parameterization
  const sqlLog = [];
  let txClientLog = [];
  const mockPgPool = {
    async query(sql, params) {
      sqlLog.push({ sql: sql.trim(), params });
      if (sql.includes('FROM lead_assignments la') && sql.includes('master_leads ml')) {
        return {
          rows: [{
            id: 'L1',
            first_name: 'Maya',
            last_name: 'Lindqvist',
            email: 'maya@example.com',
            phone: '6125550148',
            city: 'Wayzata',
            state: 'MN',
            home_value: 2150000,
            vertical: 'real_estate',
            assign_id: 'a1',
            assign_owner_uid: 'realtor_1',
            assign_ownership_status: 'active',
          }],
        };
      }
      if (sql.includes('FROM advisor_pool')) {
        return { rows: [{ uid: 'adv_1', email: 'a@b.com', service_states: ['MN'], licensed_states: ['MN'], eligible_for_routing: true }] };
      }
      return { rows: [{ id: 'L1', first_name: 'Maya' }] };
    },
    async connect() {
      return {
        async query(sql, params) {
          txClientLog.push({ sql: sql.trim(), params });
          if (sql.includes('SELECT handoffs FROM click_analytics')) {
            return { rows: [{ handoffs: [{ id: 'h_1', prospectId: 'L1', stage: 'Sent' }] }] };
          }
          return { rows: [] };
        },
        release() {},
      };
    },
  };

  const pgRepo = pgRepoMod.createPostgresRepository(mockPgPool);
  for (const methodName of Object.keys(fsRepo)) {
    assert.strictEqual(typeof pgRepo[methodName], 'function', `PostgresRepository missing Firestore method ${methodName}`);
  }

  const pgSearch = await pgRepo.searchMasterLeads({
    callerUid: 'realtor_1',
    callerEmail: 'agent@brokerage.com',
    query: '100%_Wayzata',
    vertical: 'real_estate',
  });
  assert.strictEqual(pgSearch.backend, 'postgres');
  assert.strictEqual(pgSearch.leads[0].firstName, 'Maya');
  const searchSqlCall = sqlLog.find(q => q.sql.includes('FROM lead_assignments la') && q.sql.includes('INNER JOIN master_leads ml'));
  assert.ok(searchSqlCall, 'Non-operator PG search must INNER JOIN lead_assignments & master_leads');
  assert.ok(searchSqlCall.params[0].includes('100\\%\\_wayzata'), 'SQL LIKE wildcards must be escaped');

  // Verify patchMasterLead allowlist prevents arbitrary SQL column injection
  await pgRepo.patchMasterLead('L1', { firstName: 'Maya2', 'injectedCol; DROP TABLE users;--': 'bad' });
  const updateCall = sqlLog.find(q => q.sql.startsWith('UPDATE master_leads'));
  assert.ok(updateCall && !updateCall.sql.includes('DROP TABLE'), 'Injection key must not enter SQL column identifier');
  assert.ok(updateCall.sql.includes('raw_payload = COALESCE'), 'Unknown patch keys go safely into JSONB parameter');

  // Verify transactional Click Contracts webhook update
  const whRes = await pgRepo.applyClickContractsWebhook({ ownerUid: 'realtor_1', handoffId: 'h_1', stage: 'Closed' });
  assert.strictEqual(whRes.matched, true);
  assert.strictEqual(whRes.updatedRecord.stage, 'Closed');
  assert.ok(txClientLog.some(x => x.sql === 'BEGIN') && txClientLog.some(x => x.sql === 'COMMIT'));

  // Verify state-sharded Postgres advisor pool loader
  const pgPoolRows = await pgRepo.loadRoutingPoolForStates(['MN']);
  assert.strictEqual(pgPoolRows[0].uid, 'adv_1');

  // Verify repository factory picks Postgres when env requested
  assert.strictEqual(repoFactory.resolvePortableDbBackend({ PORTABLE_DB_BACKEND: 'postgres' }), 'postgres');
  const rt = repoFactory.createPortableRuntime({ env: { PORTABLE_DB_BACKEND: 'postgres' }, pgPool: mockPgPool });
  assert.strictEqual(rt.dbBackend, 'postgres');
  assert.strictEqual(rt.repo.backend, 'postgres');

  console.log('PASS: searchMasterLeads + PostgresRepository parity & SQL safety (8/8)');
}

async function testFrontendSearchAndPagination() {
  const html = fs.readFileSync(path.join(CC_DIR, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script\s+src="(js\/[^"?]+\.js)(?:\?[^"]*)?"/g)].map(m => m[1]);
  assert.strictEqual(scripts.length, 15, 'Must keep exact 15 app script tags in index.html');

  const elements = {};
  const makeEl = (id) => {
    if (!elements[id]) {
      elements[id] = {
        id,
        innerHTML: '',
        textContent: '',
        value: '',
        style: {},
        dataset: {},
        classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle() {}, contains(c) { return this._s.has(c); } },
        setAttribute() {}, removeAttribute() {}, addEventListener() {}, appendChild(child) { if (child && child.innerHTML) this.innerHTML += child.innerHTML; }, remove() {}, querySelectorAll() { return []; }, querySelector() { return null; }, focus() {},
      };
    }
    return elements[id];
  };
  ['main-content', 'mobile-topbar', 'toast-container', 'public-shell', 'app-shell', 'mining-status', 'scoreboard-results-region', 'sb-page-subtitle'].forEach(makeEl);

  let backendSearchCalls = 0;
  const sandbox = {
    console, Math, Date, JSON, Set, Map, Array, Object, String, Number, Boolean, Promise, RegExp, Error,
    encodeURIComponent, decodeURIComponent, parseInt, parseFloat, isFinite, isNaN,
    setTimeout, clearTimeout, requestAnimationFrame: fn => { fn(); return 1; },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    navigator: { userAgent: 'Mozilla/5.0', platform: 'MacIntel', maxTouchPoints: 0, clipboard: { writeText: async () => {} } },
    document: {
      documentElement: { dataset: {} },
      body: makeEl('body'),
      readyState: 'complete',
      getElementById: (id) => elements[id] || null,
      createElement: (tag) => makeEl('_tmp_' + tag),
      querySelectorAll: () => [],
      querySelector: (sel) => (sel === '.page-subtitle' ? elements['sb-page-subtitle'] : null),
      addEventListener: () => {},
    },
    window: null,
    firebase: {
      initializeApp: () => {},
      auth: () => ({ onAuthStateChanged: () => {}, currentUser: { uid: 'op1', email: 'kprum1@gmail.com' } }),
      firestore: () => ({
        collection: () => ({
          doc: () => ({ get: async () => ({ exists: false }), set: async () => {}, update: async () => {}, collection: () => ({ doc: () => ({ get: async () => ({ exists: false }), set: async () => {} }) }) }),
          where: () => ({ where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }), limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
          add: async () => ({ id: 'doc1' }),
        }),
      }),
      functions: () => ({
        httpsCallable: (name) => async (payload) => {
          if (name === 'searchMasterLeads') {
            backendSearchCalls++;
            return {
              data: {
                operatorView: true,
                scope: 'operator',
                totalScanned: 10204,
                leads: [{ id: 'ml_deep_1', firstName: 'Soren', lastName: 'Kierkegaard', city: 'Edina', state: 'MN', priorityScore: 93, vertical: 'real_estate', niche: 'High Equity' }],
                assignments: [{ assignmentId: 'ml_deep_1', masterLeadId: 'ml_deep_1', ownerUid: 'op1', ownershipStatus: 'active', priorityScore: 93 }],
              },
            };
          }
          return { data: { leads: [], assignments: [] } };
        },
      }),
    },
  };
  sandbox.firebase.auth.GoogleAuthProvider = function () {};
  sandbox.firebase.firestore.FieldValue = { serverTimestamp: () => 'ts' };
  sandbox.window = sandbox;
  sandbox.window.open = () => {};
  sandbox.window.scrollTo = () => {};
  sandbox.window.location = { pathname: '/', hash: '', hostname: 'click-contacts.web.app' };
  sandbox.window.addEventListener = () => {};

  const ctx = vm.createContext(sandbox);
  for (const rel of scripts) {
    vm.runInContext(fs.readFileSync(path.join(CC_DIR, rel), 'utf8'), ctx, { filename: rel });
  }

  assert.deepStrictEqual(Array.from(ctx._computeServiceStatesClient(['mn', 'az'])), ['AZ', 'MN']);
  assert.deepStrictEqual(Array.from(ctx._computeServiceStatesClient([])), ['ALL']);

  // Seed 230 prospects so Page 2 exists and item 225 is beyond Page 1 (SB_PAGE_SIZE = 200)
  vm.runInContext(`
    currentUID = 'op1';
    window._isSampleDataMode = false;
    window._isSampleFallback = false;
    while (PROSPECTS.length < 230) {
      PROSPECTS.push({
        id: 'p_extra_' + PROSPECTS.length,
        firstName: PROSPECTS.length === 225 ? 'PageTwoHiddenGem' : 'Fill' + PROSPECTS.length,
        lastName: 'Homeowner',
        priorityScore: PROSPECTS.length === 225 ? 20 : 80,
        status: 'New',
        niche: 'High Equity',
        nicheId: 're-high-equity',
        email: 'fill@example.com',
        vertical: 'real_estate',
      });
    }
  `, ctx);

  ctx.navigate('lead-scoreboard');
  assert.ok(elements['main-content'].innerHTML.includes('sbGotoPage(2)'), 'Pagination bar must render Next button when totalFiltered > 200');

  // Filter finds page-2 prospect immediately via _computeScoreboardViewState, AND debounces server search
  ctx.filterProspects('PageTwoHiddenGem');
  assert.ok(elements['scoreboard-results-region'].innerHTML.includes('PageTwoHiddenGem'), 'Must match contacts on Page 2+ (not limited to first 200 DOM rows)');

  // Now search for corpus lead returned asynchronously by server searchMasterLeads
  ctx.filterProspects('Soren');
  await new Promise(r => setTimeout(r, 450));
  assert.strictEqual(backendSearchCalls, 1, 'Debounced search must invoke searchMasterLeads backend');
  assert.ok(elements['scoreboard-results-region'].innerHTML.includes('Soren Kierkegaard'), 'Server-searched lead must render in scoreboard region');
  assert.ok(elements['sb-page-subtitle'].textContent.includes('10,204'), 'Subtitle reflects server corpus scan count');

  // Clearing search restores clean unpolluted view without leaking _fromSearchResult
  ctx.filterProspects('');
  assert.ok(!elements['scoreboard-results-region'].innerHTML.includes('Soren Kierkegaard'), 'Clearing search excludes temporary search-only rows from default view');

  console.log('PASS: ClickContacts pagination, Page 2+ instant search & server searchMasterLeads (5/5)');
}

(async () => {
  await testRoutingSharding();
  await testDigestFanOut();
  await testSearchAndPostgresParity();
  if (HAS_CC_REPO) await testFrontendSearchAndPagination();
  else console.log('SKIP: ClickContacts search/pagination VM checks (sibling repo not present; covered in ClickContacts CI)');
  console.log('\nALL SPRINT 2 SCALE & PORTABILITY TESTS PASSED.');
})().catch(err => {
  console.error('SPRINT 2 TEST FAILURE:', err);
  process.exit(1);
});
