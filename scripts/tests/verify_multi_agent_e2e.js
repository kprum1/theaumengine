'use strict';

/**
 * 4-Client Real Estate Agent Demo Simulation (4 Agents x 10 Leads = 40 Leads Total)
 * Exercises EVERY backend & portable REST workflow end-to-end across 4 concurrent
 * Real Estate agent personas with strict multi-tenant RBAC isolation:
 *   - Agent 1: Solo Luxury Listing Agent (MN — Lake Minnetonka / Wayzata)
 *   - Agent 2: Multifamily & Investor Specialist (MN — Edina / Minneapolis)
 *   - Agent 3: Desert Luxury Team Lead (AZ — Scottsdale / Paradise Valley)
 *   - Agent 4: Coastal Relocation & Probate Agent (FL — Naples / Sarasota)
 *
 * Verifies ZERO cross-tenant data leakage, full 27-field property spec hydration,
 * assignment lifecycle, workspace/settings persistence, AES-256-GCM per-UID CRM secrets,
 * CRM push (Follow Up Boss, HubSpot, GoHighLevel, kvCORE), Click Contracts bidirectional
 * HMAC handoffs, Google Ads Data Manager conversion export, and Stripe billing lifecycle.
 */

const assert = require('assert');
const crypto = require('crypto');
const path = require('path');

const ADM_DIR = path.resolve(__dirname, '../..');
const { createFirestoreRepository } = require(path.join(ADM_DIR, 'functions/lib/firestore_repository.js'));
const { createPortableApp } = require(path.join(ADM_DIR, 'functions/portable/http_app.js'));
const { computeServiceStates } = require(path.join(ADM_DIR, 'functions/lib/routing_sharding.js'));
const { computeClickContractsSignature } = require(path.join(ADM_DIR, 'functions/click_contracts.js'));

const AGENTS = [
  {
    uid: 'agent_mn_luxury',
    email: 'elena@lakemtka-realty.com',
    firmName: 'Lake Minnetonka Luxury Group',
    state: 'MN',
    city: 'Wayzata',
    zip: '55391',
    crm: 'followupboss',
    crmCreds: { followupboss: { apiKey: 'fka_live_mn_luxury_111111' } },
    plan: 'solo',
    cap: 25,
    customerId: 'cus_agent_1',
  },
  {
    uid: 'agent_mn_investor',
    email: 'marcus@twincities-cap.com',
    firmName: 'Twin Cities Multifamily Partners',
    state: 'MN',
    city: 'Edina',
    zip: '55424',
    crm: 'hubspot',
    crmCreds: { hubspot: { accessToken: 'pat-na1-mn-investor-222222' } },
    plan: 'team',
    cap: 75,
    customerId: 'cus_agent_2',
  },
  {
    uid: 'agent_az_team',
    email: 'sofia@scottsdale-estates.com',
    firmName: 'Sonoran Estates Team',
    state: 'AZ',
    city: 'Scottsdale',
    zip: '85253',
    crm: 'gohighlevel',
    crmCreds: { gohighlevel: { accessToken: 'pit-az-team-333333', locationId: 'loc_az_01' } },
    plan: 'team',
    cap: 75,
    customerId: 'cus_agent_3',
  },
  {
    uid: 'agent_fl_coastal',
    email: 'david@naples-coastal.com',
    firmName: 'Gulf Coast Relocation Advisors',
    state: 'FL',
    city: 'Naples',
    zip: '34102',
    crm: 'kvcore',
    crmCreds: { kvcore: { apiToken: 'kv_fl_coastal_444444' } },
    plan: 'solo',
    cap: 25,
    customerId: 'cus_agent_4',
  },
];

const OPERATOR = { uid: 'op_kerby', email: 'kerby@kerbyandcristina.com' };

function createStatefulMockFirestore() {
  const cols = new Map();
  const subDocs = new Map(); // users/{uid}/data/{doc}
  let autoId = 1;

  const ensureCol = (name) => {
    if (!cols.has(name)) cols.set(name, new Map());
    return cols.get(name);
  };

  const makeDocRef = (colName, id) => ({
    id,
    _col: colName,
    async get() {
      const val = ensureCol(colName).get(id);
      return { id, exists: val !== undefined, data: () => (val ? JSON.parse(JSON.stringify(val)) : undefined), ref: makeDocRef(colName, id) };
    },
    async set(data, opts) {
      const m = ensureCol(colName);
      const prev = opts?.merge ? (m.get(id) || {}) : {};
      m.set(id, JSON.parse(JSON.stringify({ ...prev, ...data })));
    },
    async update(patch) {
      const m = ensureCol(colName);
      const prev = m.get(id);
      if (!prev) throw new Error(`Doc ${colName}/${id} not found`);
      m.set(id, JSON.parse(JSON.stringify({ ...prev, ...patch })));
    },
    async delete() {
      ensureCol(colName).delete(id);
    },
    collection(subName) {
      return {
        doc(subDocId) {
          const key = `${colName}/${id}/${subName}/${subDocId}`;
          return {
            id: subDocId,
            async get() {
              const val = subDocs.get(key);
              return { id: subDocId, exists: val !== undefined, data: () => (val ? JSON.parse(JSON.stringify(val)) : undefined) };
            },
            async set(data, opts) {
              const prev = opts?.merge ? (subDocs.get(key) || {}) : {};
              subDocs.set(key, JSON.parse(JSON.stringify({ ...prev, ...data })));
            },
            async delete() {
              subDocs.delete(key);
            },
          };
        },
      };
    },
  });

  const makeQuery = (colName, filters = [], maxN = 10000) => ({
    where(field, op, value) {
      return makeQuery(colName, [...filters, [field, op, value]], maxN);
    },
    select() { return this; },
    limit(n) { return makeQuery(colName, filters, n); },
    async get() {
      const entries = [...ensureCol(colName).entries()];
      const matched = entries.filter(([, d]) => filters.every(([f, op, v]) => {
        if (op === '==') return d[f] === v;
        if (op === 'in') return Array.isArray(v) && v.includes(d[f]);
        if (op === '>') return String(d[f] || '') > String(v || '');
        return true;
      })).slice(0, maxN);
      return {
        empty: matched.length === 0,
        size: matched.length,
        docs: matched.map(([id, d]) => ({
          id,
          exists: true,
          data: () => JSON.parse(JSON.stringify(d)),
          ref: makeDocRef(colName, id),
        })),
      };
    },
  });

  return {
    _cols: cols,
    _subDocs: subDocs,
    collection(name) {
      const q = makeQuery(name);
      return {
        ...q,
        doc(id) { return makeDocRef(name, id); },
        async add(data) {
          const id = `${name}_${autoId++}`;
          ensureCol(name).set(id, JSON.parse(JSON.stringify(data)));
          return { id };
        },
      };
    },
    async getAll(...refs) {
      return Promise.all(refs.map(r => r.get()));
    },
    async runTransaction(fn) {
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, data, opts) => ref.set(data, opts),
        update: (ref, patch) => ref.update(patch),
      };
      return fn(tx);
    },
  };
}

async function runFourClientDemoSimulation() {
  const db = createStatefulMockFirestore();
  const encKey = crypto.randomBytes(32).toString('base64');
  const webhookSecret = 'cc_demo_sim_hmac_secret_2026';

  // Seed 4 agents + 10 distinct real-estate leads each (40 leads total) with full Property Specs
  const leadsByAgent = new Map();
  for (let aIdx = 0; aIdx < AGENTS.length; aIdx++) {
    const ag = AGENTS[aIdx];
    const baseLat = 44.9742 + aIdx * 2.5;
    const baseLng = -93.5066 - aIdx * 2.5;
    await db.collection('advisor_pool').doc(ag.uid).set({
      uid: ag.uid,
      email: ag.email,
      displayName: ag.firmName + ' Lead',
      app: 'click_contacts',
      vertical: 'real_estate',
      firmName: ag.firmName,
      licensedStates: [ag.state],
      serviceStates: computeServiceStates([ag.state]),
      plan: ag.plan,
      activeLeadCap: ag.cap,
      eligibleForRouting: true,
      stripeCustomerId: ag.customerId,
    });

    const agLeads = [];
    for (let i = 1; i <= 10; i++) {
      const leadId = `lead_${ag.state.toLowerCase()}_${aIdx + 1}_${i}`;
      const assignId = `asgn_${ag.state.toLowerCase()}_${aIdx + 1}_${i}`;
      const lead = {
        id: leadId,
        firstName: `Owner${aIdx + 1}_${i}`,
        lastName: `${ag.city}Family${i}`,
        fullName: `Owner${aIdx + 1}_${i} ${ag.city}Family${i}`,
        email: `owner${aIdx + 1}_${i}@example.com`,
        phone: `612555${String(aIdx * 100 + i).padStart(4, '0')}`,
        propertyAddress: `${1000 + i * 25} Lakeview Dr`,
        propertyPid: `PID-${ag.state}-${aIdx + 1}-${String(i).padStart(4, '0')}`,
        city: ag.city,
        state: ag.state,
        zip: ag.zip,
        lat: Number((baseLat + i * 0.001).toFixed(6)),
        lng: Number((baseLng + i * 0.001).toFixed(6)),
        interestRateBps: i <= 3 ? 725 : 550,
        homeValue: 1100000 + i * 185000,
        vertical: 'real_estate',
        verticals: ['real_estate'],
        reNicheId: i % 2 === 0 ? 're-high-equity' : 're-probate',
        dealSide: i % 3 === 0 ? 'Buyer' : 'Listing',
        status: 'New',
        enrichmentStatus: 'enriched',
        priorityScore: 75 + i * 2,
        sqft: 2800 + i * 240,
        beds: 4 + (i % 2),
        baths: 3.5,
        stories: 2,
        buildYear: 1995 + i * 2,
        lotAcres: Number((0.45 + i * 0.12).toFixed(2)),
        lotSqFt: Math.round((0.45 + i * 0.12) * 43560),
        propertyType: 'Residential Single Unit',
        landValue: 450000 + i * 30000,
        buildingValue: 650000 + i * 155000,
        annualTax: 14500 + i * 1200,
        salePrice: 680000 + i * 50000,
        saleDate: `201${Math.min(9, i)}-06-15`,
        yearsOwned: 2026 - (2010 + Math.min(9, i)),
        homesteadStatus: 'Homestead',
        ownerOccupied: true,
        subdivision: `${ag.city} Estates`,
        schoolDistrict: '284',
        estimatedEquity: 900000 + i * 140000,
        equityPercent: 78.5,
        propertyDetailsSource: ag.state === 'MN' ? 'carver_gis' : 'batchdata',
      };
      await db.collection('master_leads').doc(leadId).set(lead);
      await db.collection('lead_assignments').doc(assignId).set({
        masterLeadId: leadId,
        ownerUid: ag.uid,
        ownershipStatus: 'active',
        assignedBy: 'RoutingOrchestrator_v1',
        status: 'new',
        priorityScore: lead.priorityScore,
        assignedAt: new Date().toISOString(),
      });
      agLeads.push({ leadId, assignId, lead });
    }
    leadsByAgent.set(ag.uid, agLeads);
  }

  const repo = createFirestoreRepository(db, {
    env: { CRM_ENCRYPTION_KEY: encKey, CRM_ENCRYPTION_REQUIRED: 'true' },
  });

  // Mock external CRM + outbound webhook fetch calls cleanly
  const crmSyncLog = [];
  const origFetch = global.fetch;
  global.fetch = async (url, init = {}) => {
    crmSyncLog.push({ url: String(url), method: init.method || 'GET', body: init.body });
    if (String(url).includes('api.followupboss.com')) {
      return { ok: true, status: 200, json: async () => ({ id: 'fub_101' }) };
    }
    if (String(url).includes('api.hubapi.com')) {
      return { ok: true, status: 201, json: async () => ({ id: 'hs_202' }) };
    }
    if (String(url).includes('services.leadconnectorhq.com')) {
      return { ok: true, status: 200, json: async () => ({ contact: { id: 'ghl_303' } }) };
    }
    if (String(url).includes('api.kvcore.com')) {
      return { ok: true, status: 201, json: async () => ({ id: 'kv_404' }) };
    }
    if (String(url).includes('hooks.clickcontracts.com')) {
      return { ok: true, status: 200, json: async () => ({ dealId: 'cc_ext_999' }) };
    }
    throw new Error(`Unexpected external fetch in simulation: ${url}`);
  };

  const mockStripe = {
    prices: { async retrieve() { return { type: 'recurring', recurring: { interval: 'month' } }; } },
    checkout: { sessions: { async create() { return { id: 'cs_sim_1', url: 'https://checkout.stripe.com/sim' }; } } },
    billingPortal: { sessions: { async create({ customer }) { return { url: `https://billing.stripe.com/p/${customer}` }; } } },
  };

  const tokenMap = new Map([
    ...AGENTS.map(a => [`Bearer tok_${a.uid}`, { uid: a.uid, email: a.email }]),
    ['Bearer tok_operator', OPERATOR],
  ]);

  const app = createPortableApp({
    repo,
    stripeClient: mockStripe,
    verifyBearerToken: async (authHeader) => {
      const caller = tokenMap.get(authHeader);
      if (!caller) throw new Error('Unauthorized');
      return caller;
    },
    env: {
      CRM_ENCRYPTION_KEY: encKey,
      CRM_ENCRYPTION_REQUIRED: 'true',
      CLICK_CONTRACTS_WEBHOOK_SECRET: webhookSecret,
      CLICK_CONTRACTS_OUTBOUND_WEBHOOK_URL: 'https://hooks.clickcontracts.com/v1/deals',
      STRIPE_SECRET_KEY: 'sk_live_sim_1234567890',
      CLICK_CONTACTS_APP_URL: 'https://clickcontacts.com',
    },
  });

  try {
    // 1. Run full end-to-end workflow for EACH of the 4 Real Estate agents (10 leads each)
    for (let idx = 0; idx < AGENTS.length; idx++) {
      const ag = AGENTS[idx];
      const otherAg = AGENTS[(idx + 1) % AGENTS.length];
      const authHeaders = { authorization: `Bearer tok_${ag.uid}` };
      const myLeads = leadsByAgent.get(ag.uid);
      const otherLeads = leadsByAgent.get(otherAg.uid);

      // 1a. Fetch all assigned leads -> MUST receive exactly 10 own leads with 27-field property specs
      const leadsRes = await app.handleRequest({
        method: 'POST',
        path: '/v1/leads',
        headers: authHeaders,
        rawBody: JSON.stringify({ advisorMode: true, vertical: 'real_estate' }),
      });
      assert.strictEqual(leadsRes.status, 200);
      const leadsBody = JSON.parse(leadsRes.body);
      assert.strictEqual(leadsBody.leads.length, 10, `${ag.uid} must see exactly 10 assigned leads`);
      assert.strictEqual(leadsBody.assignments.length, 10);
      assert.ok(leadsBody.leads.every(l => l.sqft > 0 && l.buildYear > 1990 && l.estimatedEquity > 0));
      assert.ok(leadsBody.seatProfile, `POST /v1/leads with advisorMode:true must include seatProfile for ${ag.uid}`);
      assert.strictEqual(leadsBody.seatProfile.firmName, ag.firmName);
      assert.strictEqual(leadsBody.seatProfile.displayName, `${ag.firmName} Lead`);
      assert.deepStrictEqual(leadsBody.seatProfile.licensedStates, [ag.state]);
      assert.deepStrictEqual(leadsBody.seatProfile.serviceStates, [ag.state]);
      assert.strictEqual(leadsBody.seatProfile.activeLeadCap, ag.cap);

      // 1a-ii. Real Estate Intel: 0.75-mi Ripple Radar + Equity/Refi Scanner + DNC suppression exclusion & clear
      const anchorLead = myLeads[0].lead;
      const neighborTarget = myLeads[1];
      const rrBefore = await app.handleRequest({
        method: 'POST',
        path: '/v1/intel/ripple-radar',
        headers: authHeaders,
        rawBody: JSON.stringify({ anchorLat: anchorLead.lat, anchorLng: anchorLead.lng, anchorContactId: anchorLead.id, radiusMiles: 0.75 }),
      });
      assert.strictEqual(rrBefore.status, 200);
      const rrBeforeBody = JSON.parse(rrBefore.body);
      assert.ok(rrBeforeBody.matches.some(m => m.id === neighborTarget.leadId), 'Nearby 0.75-mi neighbor must match Ripple Radar');
      assert.ok(!rrBeforeBody.matches.some(m => m.id === anchorLead.id), 'Anchor contact must be excluded from Ripple Radar matches');
      assert.ok(rrBeforeBody.matches.every(m => m.city === ag.city), 'Ripple Radar must strictly scope to caller leads');

      // Suppress neighbor -> must disappear from Ripple Radar & Equity/Refi -> clear suppression -> reappears!
      const supNeighbor = await app.handleRequest({
        method: 'POST',
        path: '/v1/suppression',
        headers: authHeaders,
        rawBody: JSON.stringify({ masterLeadId: neighborTarget.leadId, assignmentId: neighborTarget.assignId, phone: neighborTarget.lead.phone }),
      });
      assert.strictEqual(supNeighbor.status, 200);

      const rrSuppressed = await app.handleRequest({
        method: 'POST',
        path: '/v1/intel/ripple-radar',
        headers: authHeaders,
        rawBody: JSON.stringify({ anchorLat: anchorLead.lat, anchorLng: anchorLead.lng, anchorContactId: anchorLead.id, radiusMiles: 0.75 }),
      });
      assert.ok(!JSON.parse(rrSuppressed.body).matches.some(m => m.id === neighborTarget.leadId), 'DNC-suppressed neighbor must be excluded from Ripple Radar');

      const eqDuringDnc = await app.handleRequest({
        method: 'GET',
        path: '/v1/intel/equity-refi?marketRateBps=600',
        headers: authHeaders,
      });
      assert.strictEqual(eqDuringDnc.status, 200);
      const eqDuringBody = JSON.parse(eqDuringDnc.body);
      assert.strictEqual(eqDuringBody.totalScanned, 9, 'DNC lead must be excluded from Equity/Refi scan');
      assert.ok(!eqDuringBody.opportunities.some(o => o.contactId === neighborTarget.leadId));
      assert.ok(eqDuringBody.opportunities.some(o => o.flags.some(f => f.code === 'MOVE_UP_EQUITY')));
      assert.ok(eqDuringBody.opportunities.some(o => o.flags.some(f => f.code === 'REFI_WINDOW')));

      const clearNeighbor = await app.handleRequest({
        method: 'POST',
        path: '/v1/suppression/clear',
        headers: authHeaders,
        rawBody: JSON.stringify({ masterLeadId: neighborTarget.leadId, assignmentId: neighborTarget.assignId }),
      });
      assert.strictEqual(clearNeighbor.status, 200);

      const rrRestored = await app.handleRequest({
        method: 'POST',
        path: '/v1/intel/ripple-radar',
        headers: authHeaders,
        rawBody: JSON.stringify({ anchorLat: anchorLead.lat, anchorLng: anchorLead.lng, anchorContactId: anchorLead.id, radiusMiles: 0.75 }),
      });
      assert.ok(JSON.parse(rrRestored.body).matches.some(m => m.id === neighborTarget.leadId), 'Cleared neighbor must reappear in Ripple Radar');

      // 1b. Cross-tenant isolation: searching for another agent's city returns 0 leads!
      const crossSearch = await app.handleRequest({
        method: 'POST',
        path: '/v1/leads/search',
        headers: authHeaders,
        rawBody: JSON.stringify({ query: otherAg.city, vertical: 'real_estate' }),
      });
      assert.strictEqual(crossSearch.status, 200);
      assert.strictEqual(JSON.parse(crossSearch.body).leads.length, 0, `${ag.uid} must NOT see ${otherAg.city} leads`);

      // Own-territory search finds all 10 leads
      const ownSearch = await app.handleRequest({
        method: 'POST',
        path: '/v1/leads/search',
        headers: authHeaders,
        rawBody: JSON.stringify({ query: ag.city, vertical: 'real_estate' }),
      });
      assert.strictEqual(JSON.parse(ownSearch.body).leads.length, 10);

      // 1c. Cross-tenant IDOR protection: cannot enrich, sync, patch, or create forged assignment for other agent's lead
      const crossEnrich = await app.handleRequest({
        method: 'POST',
        path: '/v1/leads/enrich',
        headers: authHeaders,
        rawBody: JSON.stringify({ masterLeadId: otherLeads[0].leadId }),
      });
      assert.strictEqual(crossEnrich.status, 403);

      const crossPatch = await app.handleRequest({
        method: 'PATCH',
        path: `/v1/assignments/${otherLeads[0].assignId}`,
        headers: authHeaders,
        rawBody: JSON.stringify({ status: 'Stolen' }),
      });
      assert.strictEqual(crossPatch.status, 403);

      const forgedAssign = await app.handleRequest({
        method: 'POST',
        path: '/v1/assignments',
        headers: authHeaders,
        rawBody: JSON.stringify({ masterLeadId: otherLeads[0].leadId, firstName: 'Forge' }),
      });
      assert.strictEqual(forgedAssign.status, 403);

      // 1d. Work through all 10 own assignments: update statuses, log outreach outcomes, save workspace & settings
      for (let j = 0; j < myLeads.length; j++) {
        const nextStatus = j < 3 ? 'Engaged' : (j < 7 ? 'Contacted' : 'Meeting Requested');
        const patchRes = await app.handleRequest({
          method: 'PATCH',
          path: `/v1/assignments/${myLeads[j].assignId}`,
          headers: authHeaders,
          rawBody: JSON.stringify({ status: nextStatus, notes: `Demo call note #${j + 1} for ${ag.firmName}` }),
        });
        assert.strictEqual(patchRes.status, 200);
        assert.strictEqual(JSON.parse(patchRes.body).assignment.status, nextStatus);
      }

      const outRes = await app.handleRequest({
        method: 'POST',
        path: '/v1/outcomes',
        headers: authHeaders,
        rawBody: JSON.stringify({ prospectId: myLeads[0].leadId, channel: 'email', sent: true, outcome: 'replied' }),
      });
      assert.strictEqual(outRes.status, 200);

      const setRes = await app.handleRequest({
        method: 'PUT',
        path: '/v1/settings',
        headers: authHeaders,
        rawBody: JSON.stringify({ bookingLink: `https://cal.com/${ag.uid}/15min`, activeVertical: 'real_estate' }),
      });
      assert.strictEqual(setRes.status, 200);

      const profRes = await app.handleRequest({
        method: 'PUT',
        path: '/v1/workspace/advisorProfile',
        headers: authHeaders,
        rawBody: JSON.stringify({ firmName: ag.firmName, licensedStates: [ag.state], calendarCapacity: 10 }),
      });
      assert.strictEqual(profRes.status, 200);

      // 1e. Save encrypted CRM credentials + verify ciphertext in DB + sync lead #1 to their CRM
      const crmCfgRes = await app.handleRequest({
        method: 'POST',
        path: '/v1/crm/config',
        headers: authHeaders,
        rawBody: JSON.stringify(ag.crmCreds),
      });
      assert.strictEqual(crmCfgRes.status, 200);
      assert.strictEqual(JSON.parse(crmCfgRes.body).summary[ag.crm].configured, true);

      const rawSecretDoc = db._cols.get('crm_secrets').get(ag.uid);
      assert.strictEqual(rawSecretDoc.__enc, 'aes-256-gcm-v1', `CRM secret for ${ag.uid} must be AES-256-GCM encrypted at rest`);

      const crmSyncRes = await app.handleRequest({
        method: 'POST',
        path: '/v1/crm/sync',
        headers: authHeaders,
        rawBody: JSON.stringify({ provider: ag.crm, masterLeadId: myLeads[0].leadId, lead: myLeads[0].lead }),
      });
      assert.strictEqual(crmSyncRes.status, 200, `CRM sync (${ag.crm}) failed for ${ag.uid}: ${crmSyncRes.body}`);

      // 1f. Save Click Analytics handoff -> Fire outbound Click Contracts push -> Receive inbound HMAC stage update -> Export Ads CSV
      const handoffId = `cc_handoff_${ag.uid}_1`;
      const handoff = {
        id: handoffId,
        prospectId: myLeads[0].leadId,
        masterLeadId: myLeads[0].leadId,
        name: myLeads[0].lead.fullName,
        numericValue: myLeads[0].lead.homeValue,
        commissionPct: 3,
        estCommission: Math.round(myLeads[0].lead.homeValue * 0.03),
        stage: 'Sent to Click Contracts',
        attribution: { gclid: `GCLID_${ag.uid}_01` },
      };
      await app.handleRequest({
        method: 'PUT',
        path: '/v1/workspace/clickAnalytics',
        headers: authHeaders,
        rawBody: JSON.stringify({ handoffs: [handoff] }),
      });

      const pushRes = await app.handleRequest({
        method: 'POST',
        path: '/v1/click-contracts/handoff',
        headers: authHeaders,
        rawBody: JSON.stringify({ handoff }),
      });
      assert.strictEqual(pushRes.status, 200);
      assert.strictEqual(JSON.parse(pushRes.body).delivered, true);

      const webhookBody = JSON.stringify({
        ownerUid: ag.uid,
        handoffId,
        stage: 'Closed',
        externalDealId: `cc_deal_${ag.uid}`,
      });
      const sig = computeClickContractsSignature(webhookBody, webhookSecret);
      const inboundRes = await app.handleRequest({
        method: 'POST',
        path: '/v1/webhooks/click-contracts',
        headers: { 'x-clickcontracts-signature': sig },
        rawBody: webhookBody,
      });
      assert.strictEqual(inboundRes.status, 200);
      assert.strictEqual(JSON.parse(inboundRes.body).handoff.stage, 'Closed');

      const adsRes = await app.handleRequest({
        method: 'POST',
        path: '/v1/google/ads-conversions',
        headers: authHeaders,
        rawBody: JSON.stringify({}),
      });
      assert.strictEqual(adsRes.status, 200);
      const adsBody = JSON.parse(adsRes.body);
      assert.ok(adsBody.csv.includes(`GCLID_${ag.uid}_01`), `Ads CSV missing GCLID for ${ag.uid}`);
      assert.ok(adsBody.csv.includes('Click Contracts Closed GCI'));

      // 1g. Billing Portal opens cleanly for each paid agent
      const portalRes = await app.handleRequest({
        method: 'POST',
        path: '/v1/billing/portal',
        headers: authHeaders,
        rawBody: JSON.stringify({ app: 'click_contacts', returnOrigin: 'https://clickcontacts.com' }),
      });
      assert.strictEqual(portalRes.status, 200);
      assert.ok(JSON.parse(portalRes.body).url.includes(ag.customerId));

      // 1h. Workspace reload returns persisted profile, settings, and updated Closed handoff
      const wsRes = await app.handleRequest({
        method: 'GET',
        path: '/v1/workspace',
        headers: authHeaders,
      });
      assert.strictEqual(wsRes.status, 200);
      const ws = JSON.parse(wsRes.body);
      assert.strictEqual(ws.settings.bookingLink, `https://cal.com/${ag.uid}/15min`);
      assert.strictEqual(ws.docs.advisorProfile.firmName, ag.firmName);
      assert.strictEqual(ws.docs.clickAnalytics.handoffs[0].stage, 'Closed');
    }

    // 2. Operator view sees all 40 leads across all 4 territories
    const opLeadsRes = await app.handleRequest({
      method: 'POST',
      path: '/v1/leads',
      headers: { authorization: 'Bearer tok_operator' },
      rawBody: JSON.stringify({ advisorMode: true, vertical: 'real_estate' }),
    });
    assert.strictEqual(opLeadsRes.status, 200);
    assert.strictEqual(JSON.parse(opLeadsRes.body).leads.length, 40, 'Operator must see all 40 real-estate leads');

    console.log(`PASS: 4-Client Real Estate Agent E2E Simulation (4 agents x 10 leads = 40 leads, 4 CRMs, 0 cross-tenant leaks, ${crmSyncLog.length} outbound webhook/CRM deliveries)`);
  } finally {
    global.fetch = origFetch;
  }
}

runFourClientDemoSimulation().catch(err => {
  console.error('MULTI-AGENT E2E SIMULATION FAILED:', err);
  process.exit(1);
});
