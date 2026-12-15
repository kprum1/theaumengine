'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ADM_DIR = path.resolve(__dirname, '../..');
const { PROPERTY_SPEC_FIELDS } = require(path.join(ADM_DIR, 'functions/lib/property_specs.js'));
const pgRepoMod = require(path.join(ADM_DIR, 'functions/lib/postgres_repository.js'));
const fsRepoMod = require(path.join(ADM_DIR, 'functions/lib/firestore_repository.js'));
const { createPortableApp } = require(path.join(ADM_DIR, 'functions/portable/http_app.js'));
const migrator = require(path.join(ADM_DIR, 'scripts/export_firestore_to_postgres.js'));

function testSchemaAndPropertySpecParity() {
  const schemaSql = fs.readFileSync(path.join(ADM_DIR, 'functions/portable/schema.sql'), 'utf8');

  // Verify every canonical property spec field is mapped in postgres_repository and present in schema.sql
  assert.strictEqual(PROPERTY_SPEC_FIELDS.length, 27, 'Expected 27 canonical property spec fields');
  for (const field of PROPERTY_SPEC_FIELDS) {
    const col = pgRepoMod.PROPERTY_SPEC_COLUMN_MAP[field];
    assert.ok(col, `Missing PROPERTY_SPEC_COLUMN_MAP entry for ${field}`);
    assert.strictEqual(pgRepoMod.MASTER_LEAD_PATCH_COLUMN_MAP[field], col, `MASTER_LEAD_PATCH_COLUMN_MAP missing ${field}`);
    const colRegex = new RegExp(`\\b${col}\\b`, 'i');
    assert.ok(colRegex.test(schemaSql), `schema.sql missing column ${col} for ${field}`);
  }

  // Verify required Milestone 2 tables exist in schema.sql
  for (const tbl of [
    'master_leads',
    'advisor_pool',
    'advisor_pool_pending',
    'lead_assignments',
    'routing_queue',
    'crm_secrets',
    'click_analytics',
    'user_workspace_docs',
    'advisor_settings',
    'outreach_outcomes',
    'funnel_events',
    'routing_logs',
  ]) {
    assert.ok(schemaSql.includes(`CREATE TABLE IF NOT EXISTS ${tbl}`), `schema.sql missing table ${tbl}`);
  }

  // Verify _rowToMasterLead hydrates all 27 property specs from PG columns
  const hydrated = pgRepoMod._rowToMasterLead({
    id: 'ml_spec_1',
    first_name: 'Clara',
    last_name: 'Sorensen',
    city: 'Wayzata',
    state: 'MN',
    home_value: '2450000',
    sqft: 4820,
    beds: '5.0',
    baths: '4.50',
    stories: '2.5',
    garage_spaces: 3,
    build_year: 2019,
    lot_sqft: 54450,
    lot_acres: '1.25',
    property_type: 'Residential Lakeshore',
    land_value: '1150000',
    building_value: '1300000',
    annual_tax: '32400',
    tax_delinquent_year: '2025',
    sale_price: '1980000',
    sale_date: '2019-08',
    sale_deed_type: 'Warranty Deed',
    years_owned: 7,
    homestead_status: 'Homestead',
    owner_occupied: true,
    subdivision: 'Ferndale Point',
    school_district: '284',
    estimated_equity: '1620000',
    equity_percent: '66.1',
    open_mortgage_balance: '830000',
    avm_value: '2510000',
    property_details_source: 'hennepin_gis',
    property_details_enriched_at: '2026-12-09T12:00:00.000Z',
  });

  for (const field of PROPERTY_SPEC_FIELDS) {
    assert.notStrictEqual(hydrated[field], undefined, `_rowToMasterLead failed to hydrate ${field}`);
  }
  assert.strictEqual(hydrated.sqft, 4820);
  assert.strictEqual(hydrated.beds, 5);
  assert.strictEqual(hydrated.baths, 4.5);
  assert.strictEqual(hydrated.lotAcres, 1.25);
  assert.strictEqual(hydrated.ownerOccupied, true);
  assert.strictEqual(hydrated.equityPercent, 66.1);

  console.log('PASS: Schema & PostgresRepository 27-field Property Specs parity (27/27)');
}

async function testPortableBillingAssignmentsWorkspaceRoutes() {
  const sqlCalls = [];
  const state = {
    advisorPool: new Map([
      ['u_agent', { uid: 'u_agent', email: 'agent@clickcontacts.com', firm_name: 'Northstar Luxury', display_name: 'Demo Seat 1', licensed_states: ['MN', 'WI'], service_states: ['MN', 'WI'], app: 'click_contacts', vertical: 'real_estate', stripe_customer_id: 'cus_pg_1', plan: 'solo', active_lead_cap: 25 }],
    ]),
    assignments: new Map(),
    workspaceDocs: new Map(),
    settings: new Map(),
    outcomes: [],
  };

  const mockPool = {
    async query(sql, params = []) {
      sqlCalls.push({ sql: sql.trim(), params });

      if (sql.includes('SELECT * FROM advisor_pool WHERE uid = $1')) {
        const r = state.advisorPool.get(params[0]);
        return { rows: r ? [r] : [] };
      }
      if (sql.startsWith('UPDATE advisor_pool') && sql.includes('WHERE LOWER(email)')) {
        let count = 0;
        for (const r of state.advisorPool.values()) {
          if (r.email === params[0]) {
            r.plan = params[1];
            r.active_lead_cap = params[2];
            r.stripe_customer_id = params[4] || r.stripe_customer_id;
            r.subscription_status = params[6];
            count++;
          }
        }
        return { rows: [], rowCount: count };
      }
      if (sql.startsWith('INSERT INTO advisor_pool_pending')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE advisor_pool') && sql.includes('stripe_customer_id =')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE advisor_pool_pending') && sql.includes('stripe_customer_id =')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('INSERT INTO lead_assignments')) {
        const row = {
          id: params[0],
          master_lead_id: params[1],
          owner_uid: params[2],
          ownership_status: 'active',
          assigned_by: 'saveAlAssignment_v2',
          status: params[3],
          advisor_status: params[4],
          notes: params[5],
          priority_score: params[6],
          extra: JSON.parse(params[7]),
          assigned_at: params[8],
          updated_at: params[8],
        };
        state.assignments.set(row.id, row);
        return { rows: [row], rowCount: 1 };
      }
      if (sql.includes('SELECT * FROM lead_assignments') && sql.includes('WHERE owner_uid = $1')) {
        const rows = [...state.assignments.values()].filter(r => r.owner_uid === params[0]);
        return { rows };
      }
      if (sql.includes('SELECT * FROM lead_assignments WHERE id = $1')) {
        const r = state.assignments.get(params[0]);
        return { rows: r ? [r] : [] };
      }
      if (sql.startsWith('UPDATE lead_assignments SET')) {
        const id = params[params.length - 1];
        const r = state.assignments.get(id);
        if (r) {
          r.status = params[0];
          r.updated_at = params[params.length - 2];
        }
        return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
      }
      if (sql.startsWith('INSERT INTO user_workspace_docs')) {
        state.workspaceDocs.set(`${params[0]}:${params[1]}`, { doc_name: params[1], data: JSON.parse(params[2]), updated_at: params[3] });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('SELECT doc_name, data, updated_at FROM user_workspace_docs')) {
        const rows = [];
        for (const [k, v] of state.workspaceDocs.entries()) {
          if (k.startsWith(`${params[0]}:`)) rows.push(v);
        }
        return { rows };
      }
      if (sql.includes('SELECT handoffs, updated_at FROM click_analytics')) {
        return { rows: [] };
      }
      if (sql.startsWith('INSERT INTO advisor_settings')) {
        state.settings.set(params[0], {
          uid: params[0],
          booking_link: params[1],
          active_vertical: params[2] || 'real_estate',
          updated_at: params[3],
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('SELECT * FROM advisor_settings WHERE uid = $1')) {
        const r = state.settings.get(params[0]);
        return { rows: r ? [r] : [] };
      }
      if (sql.startsWith('INSERT INTO outreach_outcomes')) {
        const row = {
          id: params[0],
          advisor_uid: params[1],
          prospect_id: params[2],
          niche_id: params[3],
          channel: params[4],
          stage: params[5],
          angle: params[6],
          variant_chosen: params[7],
          edited_before_send: params[8],
          sent: params[9],
          outcome: params[10],
          ts: params[11],
          created_at: params[12],
        };
        state.outcomes.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (sql.includes('SELECT * FROM outreach_outcomes WHERE advisor_uid = $1')) {
        return { rows: state.outcomes.filter(o => o.advisor_uid === params[0]) };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const pgRepo = pgRepoMod.createPostgresRepository(mockPool);
  const fsRepo = fsRepoMod.createFirestoreRepository({ collection: () => ({ doc: () => ({}) }) });
  for (const k of Object.keys(fsRepo)) {
    assert.strictEqual(typeof pgRepo[k], 'function', `PostgresRepo missing Firestore method ${k}`);
  }

  const mockStripe = {
    prices: { async retrieve() { return { type: 'recurring', recurring: { interval: 'month' } }; } },
    checkout: {
      sessions: {
        async create(params) {
          return { id: 'cs_pg_123', url: `https://checkout.stripe.com/c/pay/cs_pg_123?mode=${params.mode}` };
        },
      },
    },
    billingPortal: {
      sessions: {
        async create({ customer }) {
          return { url: `https://billing.stripe.com/p/session/${customer}` };
        },
      },
    },
    webhooks: {
      constructEvent(rawBody, sig, secret) {
        if (sig !== 'valid_sig' || secret !== 'whsec_test_live_12345') {
          throw new Error('Bad signature');
        }
        return JSON.parse(rawBody);
      },
    },
  };

  const app = createPortableApp({
    repo: pgRepo,
    stripeClient: mockStripe,
    verifyBearerToken: async (auth) => {
      if (auth === 'Bearer agent-tok') return { uid: 'u_agent', email: 'agent@clickcontacts.com' };
      if (auth === 'Bearer other-tok') return { uid: 'u_other', email: 'other@brokerage.com' };
      throw new Error('Unauthorized');
    },
    env: {
      STRIPE_SECRET_KEY: 'sk_live_test_1234567890',
      STRIPE_WEBHOOK_SECRET: 'whsec_test_live_12345',
      STRIPE_PRICE_ID_CC_TEAM: 'price_team_monthly_123',
      CLICK_CONTACTS_APP_URL: 'https://clickcontacts.com',
    },
  });

  // 1. /health reports dbBackend: postgres
  const health = await app.handleRequest({ method: 'GET', path: '/health' });
  assert.strictEqual(health.status, 200);
  assert.strictEqual(JSON.parse(health.body).dbBackend, 'postgres');

  // 1b. POST /v1/leads with advisorMode: true hydrates seatProfile from advisor_pool in Postgres
  const pgLeadsRes = await app.handleRequest({
    method: 'POST',
    path: '/v1/leads',
    headers: { authorization: 'Bearer agent-tok' },
    rawBody: JSON.stringify({ advisorMode: true, vertical: 'real_estate' }),
  });
  assert.strictEqual(pgLeadsRes.status, 200);
  const pgLeadsBody = JSON.parse(pgLeadsRes.body);
  assert.deepStrictEqual(pgLeadsBody.seatProfile, {
    firmName: 'Northstar Luxury',
    displayName: 'Demo Seat 1',
    serviceStates: ['MN', 'WI'],
    licensedStates: ['MN', 'WI'],
    activeLeadCap: 25,
  });

  // 2. Public POST /v1/billing/checkout
  const checkoutRes = await app.handleRequest({
    method: 'POST',
    path: '/v1/billing/checkout',
    headers: { origin: 'https://clickcontacts.com' },
    rawBody: JSON.stringify({ email: 'agent@clickcontacts.com', app: 'click_contacts', plan: 'team' }),
  });
  assert.strictEqual(checkoutRes.status, 200);
  const checkoutBody = JSON.parse(checkoutRes.body);
  assert.strictEqual(checkoutBody.sessionId, 'cs_pg_123');
  assert.strictEqual(checkoutBody.mode, 'subscription');

  // 3. POST /v1/webhooks/stripe (reject bad sig, accept valid sig and update PG)
  const badWebhook = await app.handleRequest({
    method: 'POST',
    path: '/v1/webhooks/stripe',
    headers: { 'stripe-signature': 'wrong_sig' },
    rawBody: JSON.stringify({ type: 'checkout.session.completed' }),
  });
  assert.strictEqual(badWebhook.status, 400);

  const okWebhook = await app.handleRequest({
    method: 'POST',
    path: '/v1/webhooks/stripe',
    headers: { 'stripe-signature': 'valid_sig' },
    rawBody: JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_pg_123',
          customer: 'cus_pg_1',
          subscription: 'sub_pg_1',
          customer_email: 'agent@clickcontacts.com',
          amount_total: 125000,
          metadata: { app: 'click_contacts', vertical: 'real_estate', plan: 'team', geography: 'MN' },
        },
      },
    }),
  });
  assert.strictEqual(okWebhook.status, 200);
  assert.strictEqual(state.advisorPool.get('u_agent').plan, 'team');
  assert.strictEqual(state.advisorPool.get('u_agent').active_lead_cap, 75);

  // 4. Authenticated POST /v1/billing/portal
  const portalRes = await app.handleRequest({
    method: 'POST',
    path: '/v1/billing/portal',
    headers: { authorization: 'Bearer agent-tok' },
    rawBody: JSON.stringify({ app: 'click_contacts', returnOrigin: 'https://clickcontacts.com' }),
  });
  assert.strictEqual(portalRes.status, 200);
  assert.ok(JSON.parse(portalRes.body).url.includes('cus_pg_1'));

  // 5. Assignments CRUD + Milestone 1 IDOR guard
  const idorCreate = await app.handleRequest({
    method: 'POST',
    path: '/v1/assignments',
    headers: { authorization: 'Bearer agent-tok' },
    rawBody: JSON.stringify({ masterLeadId: 'victim_lead_999', firstName: 'Spoof' }),
  });
  assert.strictEqual(idorCreate.status, 403, 'Non-operator must NOT inject masterLeadId via POST /v1/assignments');

  const createdAssign = await app.handleRequest({
    method: 'POST',
    path: '/v1/assignments',
    headers: { authorization: 'Bearer agent-tok' },
    rawBody: JSON.stringify({ firstName: 'Soren', lastName: 'Berg', status: 'New' }),
  });
  assert.strictEqual(createdAssign.status, 200);
  const assignId = JSON.parse(createdAssign.body).assignment.assignmentId;

  const crossTenantPatch = await app.handleRequest({
    method: 'PATCH',
    path: `/v1/assignments/${assignId}`,
    headers: { authorization: 'Bearer other-tok' },
    rawBody: JSON.stringify({ status: 'Hacked' }),
  });
  assert.strictEqual(crossTenantPatch.status, 403, 'Other user must NOT patch someone else assignment');

  const ownerPatch = await app.handleRequest({
    method: 'PATCH',
    path: `/v1/assignments/${assignId}`,
    headers: { authorization: 'Bearer agent-tok' },
    rawBody: JSON.stringify({ status: 'Contacted' }),
  });
  assert.strictEqual(ownerPatch.status, 200);
  assert.strictEqual(JSON.parse(ownerPatch.body).assignment.status, 'Contacted');

  // 6. Workspace docs, Settings, and Outcomes
  const badDoc = await app.handleRequest({
    method: 'PUT',
    path: '/v1/workspace/evilDoc',
    headers: { authorization: 'Bearer agent-tok' },
    rawBody: JSON.stringify({ foo: 'bar' }),
  });
  assert.strictEqual(badDoc.status, 400);

  const saveProfile = await app.handleRequest({
    method: 'PUT',
    path: '/v1/workspace/advisorProfile',
    headers: { authorization: 'Bearer agent-tok' },
    rawBody: JSON.stringify({ licensedStates: ['MN', 'WI'], firmName: 'Northstar Realty', activeLeadCap: 9999 }),
  });
  assert.strictEqual(saveProfile.status, 200);
  // Ensure activeLeadCap was NEVER escalated via advisorProfile save
  assert.strictEqual(state.advisorPool.get('u_agent').active_lead_cap, 75);

  const saveSettings = await app.handleRequest({
    method: 'PUT',
    path: '/v1/settings',
    headers: { authorization: 'Bearer agent-tok' },
    rawBody: JSON.stringify({ bookingLink: 'https://cal.com/agent', activeVertical: 'real_estate' }),
  });
  assert.strictEqual(saveSettings.status, 200);

  const wsRes = await app.handleRequest({
    method: 'GET',
    path: '/v1/workspace',
    headers: { authorization: 'Bearer agent-tok' },
  });
  assert.strictEqual(wsRes.status, 200);
  const wsBody = JSON.parse(wsRes.body);
  assert.strictEqual(wsBody.settings.bookingLink, 'https://cal.com/agent');
  assert.deepStrictEqual(wsBody.docs.advisorProfile.licensedStates, ['MN', 'WI']);

  const createOut = await app.handleRequest({
    method: 'POST',
    path: '/v1/outcomes',
    headers: { authorization: 'Bearer agent-tok' },
    rawBody: JSON.stringify({ prospectId: 'p1', channel: 'email', sent: true, outcome: 'replied' }),
  });
  assert.strictEqual(createOut.status, 200);
  const listOut = await app.handleRequest({
    method: 'GET',
    path: '/v1/outcomes',
    headers: { authorization: 'Bearer agent-tok' },
  });
  assert.strictEqual(JSON.parse(listOut.body).count, 1);

  console.log('PASS: Portable Billing, Assignments (with IDOR guard), Workspace, Settings & Outcomes routes (12/12)');
}

async function testArtifactsAndMigrationScript() {
  const compose = fs.readFileSync(path.join(ADM_DIR, 'functions/portable/docker-compose.yml'), 'utf8');
  assert.ok(compose.includes('postgres:16-alpine'), 'docker-compose must use Postgres 16');
  assert.ok(compose.includes('schema.sql:/docker-entrypoint-initdb.d/01-schema.sql'), 'docker-compose must auto-apply schema.sql');
  assert.ok(compose.includes('INSTALL_PG: "true"'), 'docker-compose must build API image with pg installed');

  const openapi = fs.readFileSync(path.join(ADM_DIR, 'functions/portable/openapi.yaml'), 'utf8');
  assert.ok(openapi.includes('openapi: 3.1.0'), 'openapi.yaml must declare OpenAPI 3.1.0');
  for (const route of [
    '/health:',
    '/v1/leads:',
    '/v1/leads/search:',
    '/v1/leads/enrich:',
    '/v1/assignments:',
    '/v1/assignments/{assignmentId}:',
    '/v1/workspace:',
    '/v1/workspace/{docName}:',
    '/v1/settings:',
    '/v1/outcomes:',
    '/v1/billing/checkout:',
    '/v1/billing/portal:',
    '/v1/webhooks/stripe:',
    '/v1/webhooks/click-contracts:',
    '/v1/suppression:',
    '/v1/suppression/clear:',
    '/v1/intel/ripple-radar:',
    '/v1/intel/equity-refi:',
    '/v1/admin/readiness:',
  ]) {
    assert.ok(openapi.includes(route), `openapi.yaml missing route ${route}`);
  }

  const indexSrc = fs.readFileSync(path.join(ADM_DIR, 'functions/index.js'), 'utf8');
  for (const callableName of ['clearSuppressedContact', 'runRippleRadar', 'scanEquityAndRefiOpportunities']) {
    assert.ok(indexSrc.includes(`exports.${callableName} = onCall(`), `functions/index.js missing callable export ${callableName}`);
  }

  // Test Firestore -> Postgres migration mapping & SQL generation
  const mappedLead = migrator.mapMasterLeadRow('ml_mig_1', {
    firstName: 'Elin',
    lastName: 'Nystrom',
    city: 'Edina',
    state: 'MN',
    homeValue: 1850000,
    sqft: 3900,
    beds: 4,
    baths: 3.5,
    buildYear: 2016,
    lotAcres: 0.48,
    ownerOccupied: true,
    estimatedEquity: 1200000,
    equityPercent: 64.9,
    propertyDetailsSource: 'hennepin_gis',
  });
  assert.strictEqual(mappedLead.sqft, 3900);
  assert.strictEqual(mappedLead.lot_acres, 0.48);
  assert.strictEqual(mappedLead.owner_occupied, true);
  assert.strictEqual(mappedLead.estimated_equity, 1200000);

  const sqlLine = migrator.buildSqlLine('master_leads', ['id'], mappedLead, migrator.MASTER_LEAD_COL_TYPES);
  assert.ok(sqlLine.startsWith('INSERT INTO master_leads (') && sqlLine.includes('ON CONFLICT (id) DO UPDATE SET'));

  // Run dry-run and SQL-stream export against mock Firestore
  const mockDocs = {
    master_leads: [{ id: 'ml_mig_1', data: () => ({ firstName: 'Elin', sqft: 3900, state: 'MN' }) }],
    advisor_pool: [{ id: 'u1', data: () => ({ email: 'a@b.com', licensedStates: ['MN'] }) }],
    advisor_pool_pending: [{ id: 'p_at_b.com', data: () => ({ email: 'p@b.com', plan: 'team', activeLeadCap: 75 }) }],
    lead_assignments: [{ id: 'as1', data: () => ({ ownerUid: 'u1', masterLeadId: 'ml_mig_1' }) }],
    crm_secrets: [{ id: 'u1', data: () => ({ hubspot: { accessToken: 'pat-secret-do-not-print' } }) }],
    advisor_settings: [{ id: 'u1', data: () => ({ bookingLink: 'https://cal.com/u1', activeVertical: 'real_estate' }) }],
    outreach_outcomes: [{ id: 'o1', data: () => ({ advisorUid: 'u1', channel: 'email', sent: true }) }],
  };
  const mockDb = {
    collection: (name) => ({
      limit() { return this; },
      async get() { return { docs: mockDocs[name] || [] }; },
      async listDocuments() { return [{ id: 'u1' }]; },
      doc: () => ({
        collection: () => ({
          doc: (docName) => ({
            async get() {
              if (docName === 'clickAnalytics') return { exists: true, data: () => ({ handoffs: [{ id: 'h1' }] }) };
              return { exists: false };
            },
          }),
        }),
      }),
    }),
  };

  let sqlOutput = '';
  const encKey = Buffer.alloc(32, 7).toString('base64');
  const res = await migrator.runMigration({
    db: mockDb,
    sqlStream: { write(chunk) { sqlOutput += chunk; } },
    dryRun: false,
    env: { CRM_ENCRYPTION_KEY: encKey },
    logger: { info() {} },
  });
  assert.strictEqual(res.stats.master_leads, 1);
  assert.strictEqual(res.stats.advisor_pool, 1);
  assert.strictEqual(res.stats.advisor_pool_pending, 1);
  assert.strictEqual(res.stats.lead_assignments, 1);
  assert.strictEqual(res.stats.crm_secrets, 1);
  assert.strictEqual(res.stats.click_analytics, 1);
  assert.ok(!sqlOutput.includes('pat-secret-do-not-print'), 'Exported crm_secrets SQL must encrypt plaintext secrets when CRM_ENCRYPTION_KEY is set');
  assert.ok(sqlOutput.includes('aes-256-gcm-v1'), 'Exported crm_secrets SQL must contain AES-256-GCM envelope');

  console.log('PASS: Docker Compose, OpenAPI 3.1 spec & Firestore->Postgres migration script (8/8)');
}

(async () => {
  testSchemaAndPropertySpecParity();
  await testPortableBillingAssignmentsWorkspaceRoutes();
  await testArtifactsAndMigrationScript();
  console.log('\nALL MILESTONE 2 AWS PARITY TESTS PASSED.');
})().catch(err => {
  console.error('AWS PARITY TEST FAILURE:', err);
  process.exit(1);
});
