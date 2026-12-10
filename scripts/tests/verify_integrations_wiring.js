'use strict';

const assert = require('assert');
const {
  isConfiguredSecret,
  isConfiguredUrl,
  resolveClickContactsAppUrl,
  resolveClickContactsFromEmail,
  getIntegrationReadinessReport,
} = require('../../functions/lib/env_config');
const {
  buildCheckoutSessionParams,
  handleStripeWebhookEvent,
  createCustomerPortalSession,
} = require('../../functions/lib/billing');
const {
  verifyClickContractsSignature,
  sendClickContractsOutboundHandoff,
} = require('../../functions/click_contracts');
const {
  uploadGoogleAdsConversions,
} = require('../../functions/google_stack');
const {
  enrichWithApollo,
  enrichWithSkipTrace,
} = require('../../functions/enrichment');
const { resolveDigestBrand } = require('../../functions/digest');
const { createPortableApp } = require('../../functions/portable/http_app');
const { exportAds, pushClickContractsHandoff, getIntegrationReadiness } = require('../../functions/lib/service_handlers');

function createMockFirestore() {
  const store = {
    advisor_pool: new Map(),
    advisor_pool_pending: new Map(),
    routing_logs: [],
  };
  let autoId = 1;

  const makeDocRef = (col, id) => ({
    id,
    async get() {
      const val = store[col].get(id);
      return { id, exists: val !== undefined, data: () => (val ? { ...val } : undefined), ref: makeDocRef(col, id) };
    },
    async set(data, opts) {
      const prev = opts?.merge ? (store[col].get(id) || {}) : {};
      store[col].set(id, { ...prev, ...data });
    },
    async update(patch) {
      const prev = store[col].get(id) || {};
      store[col].set(id, { ...prev, ...patch });
    },
  });

  return {
    _store: store,
    collection(col) {
      if (!store[col]) store[col] = new Map();
      return {
        doc(id) {
          return makeDocRef(col, id);
        },
        async add(data) {
          const id = `${col}_${autoId++}`;
          if (Array.isArray(store[col])) store[col].push({ id, ...data });
          else store[col].set(id, { ...data });
          return { id };
        },
        where(field, op, value) {
          return {
            limit(n) {
              return {
                async get() {
                  const entries = store[col] instanceof Map ? [...store[col].entries()] : [];
                  const matched = entries
                    .filter(([, d]) => op === '==' && d[field] === value)
                    .slice(0, n)
                    .map(([id, d]) => ({ id, exists: true, data: () => ({ ...d }), ref: makeDocRef(col, id) }));
                  return { empty: matched.length === 0, size: matched.length, docs: matched };
                },
              };
            },
          };
        },
      };
    },
  };
}

async function run() {
  // 1. Env config & placeholder detection + custom domain resolution
  assert.strictEqual(isConfiguredSecret(''), false);
  assert.strictEqual(isConfiguredSecret('sk_test_REPLACE_ME'), false);
  assert.strictEqual(isConfiguredSecret('whsec_REPLACE_ME'), false);
  assert.strictEqual(isConfiguredSecret('your_api_key'), false);
  assert.strictEqual(isConfiguredSecret('sk_live_51RealSecretValue12345'), true);
  assert.strictEqual(isConfiguredUrl('https://clickcontacts.com'), true);
  assert.strictEqual(isConfiguredUrl('http://clickcontacts.com'), false);

  assert.strictEqual(
    resolveClickContactsAppUrl({}, 'https://clickcontacts.com/'),
    'https://clickcontacts.com'
  );
  assert.strictEqual(
    resolveClickContactsAppUrl({ CLICK_CONTACTS_APP_URL: 'https://clickcontacts.com' }, 'https://evil.example.net'),
    'https://clickcontacts.com'
  );
  assert.strictEqual(
    resolveClickContactsFromEmail({ CLICK_CONTACTS_FROM_EMAIL: 'hello@clickcontacts.com' }),
    'hello@clickcontacts.com'
  );
  assert.strictEqual(
    resolveClickContactsFromEmail({ CLICK_CONTACTS_FROM_EMAIL: 'bad-email' }),
    'hello@theaumengine.com'
  );

  const report = getIntegrationReadinessReport({
    PDL_API_KEY: 'pdl_live_123456',
    STRIPE_SECRET_KEY: 'sk_test_REPLACE_ME',
    CLICK_CONTRACTS_WEBHOOK_SECRET: 'cc_hmac_secret_abc123',
    CLICK_CONTRACTS_OUTBOUND_WEBHOOK_URL: 'https://api.clickcontacts.com/webhooks/handoff',
    CRM_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    CRM_ENCRYPTION_REQUIRED: 'true',
  });
  assert.strictEqual(report.capabilities.enrichmentWaterfall.pdl, true);
  assert.strictEqual(report.capabilities.stripeBilling.checkoutReady, false);
  assert.strictEqual(report.capabilities.clickContracts.inboundWebhookReady, true);
  assert.strictEqual(report.capabilities.clickContracts.outboundPushReady, true);
  assert.strictEqual(report.capabilities.security.crmEncryptionReady, true);
  assert.strictEqual(report.capabilities.security.crmEncryptionRequired, true);
  assert.strictEqual(JSON.stringify(report).includes('pdl_live_123456'), false, 'Readiness report must never leak raw secrets');
  assert.strictEqual(JSON.stringify(report).includes('0123456789abcdef'), false, 'Readiness report must never leak CRM_ENCRYPTION_KEY');
  console.log('PASS: env_config placeholder checks, domain allowlist & zero-secret readiness report');

  // 2. Stripe Checkout auto-mode (recurring vs one-time), webhook lifecycle & portal
  const mockStripe = {
    prices: {
      async retrieve(id) {
        return id === 'price_team_monthly'
          ? { id, type: 'recurring', recurring: { interval: 'month' } }
          : { id, type: 'one_time', recurring: null };
      },
    },
    customers: {
      async list({ email }) {
        return { data: email === 'agent@clickcontacts.com' ? [{ id: 'cus_test_123' }] : [] };
      },
    },
    billingPortal: {
      sessions: {
        async create({ customer, return_url }) {
          return { url: `https://billing.stripe.com/p/session/${customer}?return=${encodeURIComponent(return_url)}` };
        },
      },
    },
  };

  const teamSubParams = await buildCheckoutSessionParams({
    stripeClient: mockStripe,
    body: { email: 'team@clickcontacts.com', app: 'click_contacts', plan: 'team', returnOrigin: 'https://clickcontacts.com' },
    env: { STRIPE_PRICE_ID_CC_TEAM: 'price_team_monthly' },
  });
  assert.strictEqual(teamSubParams.mode, 'subscription');
  assert.strictEqual(teamSubParams.line_items[0].price, 'price_team_monthly');
  assert.strictEqual(teamSubParams.success_url, 'https://clickcontacts.com/?payment=success&session_id={CHECKOUT_SESSION_ID}');
  assert.ok(teamSubParams.subscription_data?.metadata?.plan === 'team');

  const soloOneTimeParams = await buildCheckoutSessionParams({
    stripeClient: mockStripe,
    body: { email: 'solo@clickcontacts.com', app: 'click_contacts', plan: 'solo', returnOrigin: 'https://evil.org' },
    env: { CLICK_CONTACTS_APP_URL: 'https://click-contacts.web.app' },
  });
  assert.strictEqual(soloOneTimeParams.mode, 'payment');
  assert.strictEqual(soloOneTimeParams.line_items[0].price_data.unit_amount, 50000);
  assert.strictEqual(soloOneTimeParams.success_url, 'https://click-contacts.web.app/?payment=success&session_id={CHECKOUT_SESSION_ID}');

  const mockDb = createMockFirestore();
  await handleStripeWebhookEvent({
    db: mockDb,
    logger: { info() {}, warn() {} },
    event: {
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_live_1',
          customer: 'cus_team_1',
          subscription: 'sub_team_1',
          customer_email: 'kerbyteam@example.com',
          amount_total: 125000,
          metadata: { app: 'click_contacts', vertical: 'real_estate', plan: 'team', geography: 'MN' },
        },
      },
    },
  });
  const pendingDoc = mockDb._store.advisor_pool_pending.get('kerbyteam_at_example.com');
  assert.ok(pendingDoc, 'Expected pending advisor doc created');
  assert.strictEqual(pendingDoc.activeLeadCap, 75);
  assert.strictEqual(pendingDoc.stripeCustomerId, 'cus_team_1');
  assert.strictEqual(pendingDoc.subscriptionStatus, 'active');

  await handleStripeWebhookEvent({
    db: mockDb,
    logger: { info() {}, warn() {} },
    event: {
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_team_1', customer: 'cus_team_1', status: 'canceled' } },
    },
  });
  assert.strictEqual(mockDb._store.advisor_pool_pending.get('kerbyteam_at_example.com').subscriptionStatus, 'canceled');
  assert.strictEqual(mockDb._store.advisor_pool_pending.get('kerbyteam_at_example.com').eligibleForRouting, false);

  const portalRes = await createCustomerPortalSession({
    stripeClient: mockStripe,
    db: mockDb,
    caller: { uid: 'uid_agent_1', email: 'agent@clickcontacts.com' },
    data: { app: 'click_contacts', returnOrigin: 'https://clickcontacts.com' },
    env: {},
  });
  assert.strictEqual(portalRes.ok, true);
  assert.ok(portalRes.url.includes('cus_test_123'));
  assert.ok(portalRes.url.includes(encodeURIComponent('https://clickcontacts.com/')));
  console.log('PASS: Stripe auto recurring/one-time checkout, full webhook lifecycle & billing portal');

  // 3. Click Contracts outbound HMAC-signed webhook push + SSRF guard
  const unconfiguredPush = await sendClickContractsOutboundHandoff({
    handoff: { id: 'cc_1', name: 'Jane Doe' },
    webhookUrl: '',
    secret: '',
  });
  assert.strictEqual(unconfiguredPush.configured, false);
  assert.strictEqual(unconfiguredPush.delivered, false);

  let ssrfBlocked = false;
  try {
    await sendClickContractsOutboundHandoff({
      handoff: { id: 'cc_1', name: 'Jane Doe' },
      webhookUrl: 'https://127.0.0.1/hook',
      secret: 'cc_shared_secret_999',
    });
  } catch (_) {
    ssrfBlocked = true;
  }
  assert.strictEqual(ssrfBlocked, true, 'Expected SSRF guard to block loopback URL');

  let capturedReq = null;
  const deliveredPush = await sendClickContractsOutboundHandoff({
    handoff: { id: 'cc_42', prospectId: 'p_42', name: 'Jane Doe', numericValue: 1500000, commissionPct: 3, estCommission: 45000 },
    ownerUid: 'uid_1',
    ownerEmail: 'kerby@kerbyandcristina.com',
    webhookUrl: 'https://hooks.clickcontracts.com/v1/deals',
    secret: 'cc_shared_secret_999',
    fetchImpl: async (url, init) => {
      capturedReq = { url, init };
      return {
        ok: true,
        status: 201,
        async json() {
          return { externalDealId: 'env_9001', clickContractsUrl: 'https://clickcontracts.com/deals/env_9001' };
        },
      };
    },
  });
  assert.strictEqual(deliveredPush.delivered, true);
  assert.strictEqual(deliveredPush.externalDealId, 'env_9001');
  assert.strictEqual(
    verifyClickContractsSignature(capturedReq.init.body, capturedReq.init.headers['X-ClickContracts-Signature'], 'cc_shared_secret_999'),
    true,
    'Outbound signature must verify cleanly with shared HMAC verifier'
  );
  console.log('PASS: Click Contracts outbound HMAC-SHA256 webhook push & SSRF protection');

  // 4. Google Ads Data Manager API direct upload (OAuth exchange + ingest)
  const missingAds = await uploadGoogleAdsConversions({
    handoffs: [{ id: 'h1', email: 'buyer@example.com', estCommission: 35000, stage: 'Closed' }],
    customerId: '',
    developerToken: '',
  });
  assert.strictEqual(missingAds.configured, false);
  assert.ok(missingAds.missingKeys.includes('GOOGLE_ADS_DEVELOPER_TOKEN'));

  const adsCalls = [];
  const uploadedAds = await uploadGoogleAdsConversions({
    handoffs: [
      { id: 'h1', email: 'buyer@example.com', estCommission: 42000, stage: 'Closed', attribution: { gclid: 'EAIaIQobTest123' } },
    ],
    customerId: '123-456-7890',
    loginCustomerId: '999-888-7777',
    developerToken: 'dev_tok_real_123',
    clientId: 'client_id_123',
    clientSecret: 'client_sec_123',
    refreshToken: 'refresh_tok_123',
    validateOnly: true,
    fetchImpl: async (url, init) => {
      adsCalls.push({ url, init });
      if (url.includes('oauth2.googleapis.com')) {
        return { ok: true, status: 200, async json() { return { access_token: 'ya29.test_access_token' }; } };
      }
      return { ok: true, status: 200, async json() { return { requestId: 'req_dm_1' }; } };
    },
  });
  assert.strictEqual(uploadedAds.uploaded, true);
  assert.strictEqual(uploadedAds.uploadedCount, 1);
  assert.strictEqual(adsCalls.length, 2);
  assert.strictEqual(adsCalls[1].init.headers['developer-token'], 'dev_tok_real_123');
  assert.strictEqual(adsCalls[1].init.headers['login-customer-id'], '9998887777');
  assert.strictEqual(adsCalls[1].init.headers.Authorization, 'Bearer ya29.test_access_token');
  console.log('PASS: Google Ads Data Manager OAuth2 + direct events:ingest upload');

  // 5. Enrichment placeholder safety + BatchData -> RealEstateAPI fallback
  const apolloPlaceholder = await enrichWithApollo({ firstName: 'Jane', lastName: 'Doe', company: 'Acme' }, 'REPLACE_ME');
  assert.strictEqual(apolloPlaceholder.matched, false);
  assert.ok(apolloPlaceholder.skipped);

  const origFetch = global.fetch;
  const fetchTargets = [];
  global.fetch = async (url) => {
    fetchTargets.push(url);
    if (url.includes('batchdata.com')) {
      return { ok: false, status: 404, async json() { return {}; } };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          data: {
            owner: { firstName: 'Robert', lastName: 'Miller' },
            phones: [{ number: '6125550199', lineType: 'mobile' }],
            emails: ['robert@miller.example'],
          },
        };
      },
    };
  };
  try {
    const fallbackRes = await enrichWithSkipTrace(
      { firstName: 'Robert', lastName: 'Miller', propertyAddress: '100 Lake St', city: 'Wayzata', state: 'MN', zip: '55391' },
      { batchDataKey: 'bd_live_key_1234', realEstateApiKey: 're_live_key_5678' }
    );
    assert.strictEqual(fallbackRes.matched, true);
    assert.strictEqual(fallbackRes.provider, 'realestateapi');
    assert.strictEqual(fallbackRes.fallbackFrom, 'batchdata');
    assert.strictEqual(fallbackRes.phone, '6125550199');
    assert.strictEqual(fetchTargets.length, 2);

    // DNC / TCPA litigator propagation from BatchData must surface dnc + litigator and return no phone
    global.fetch = async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          results: {
            data: [{
              persons: [{
                firstName: 'Robert',
                lastName: 'Miller',
                litigator: true,
                phones: [{ number: '6125550199', dncFlag: true, tcpaFlag: true }],
                emails: [{ address: 'robert@miller.example' }],
              }],
            }],
          },
        };
      },
    });
    const litigatorRes = await enrichWithSkipTrace(
      { firstName: 'Robert', lastName: 'Miller', propertyAddress: '100 Lake St', city: 'Wayzata', state: 'MN', zip: '55391' },
      { batchDataKey: 'bd_live_key_1234' }
    );
    assert.strictEqual(litigatorRes.matched, false);
    assert.strictEqual(litigatorRes.dnc, true);
    assert.strictEqual(litigatorRes.litigator, true);
    assert.strictEqual(litigatorRes.reason, 'tcpa_litigator');

    // All-phones-DNC from RealEstateAPI must surface dnc: true and never return DNC phone
    global.fetch = async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          data: {
            owner: { firstName: 'Robert', lastName: 'Miller' },
            phones: [{ number: '6125550188', dnc: true }],
            emails: [],
          },
        };
      },
    });
    const dncOnlyRes = await enrichWithSkipTrace(
      { firstName: 'Robert', lastName: 'Miller', propertyAddress: '100 Lake St', city: 'Wayzata', state: 'MN', zip: '55391' },
      { realEstateApiKey: 're_live_key_5678' }
    );
    assert.strictEqual(dncOnlyRes.matched, false);
    assert.strictEqual(dncOnlyRes.dnc, true);
    assert.strictEqual(dncOnlyRes.litigator, false);
    assert.strictEqual(dncOnlyRes.reason, 'federal_dnc');
  } finally {
    global.fetch = origFetch;
  }
  console.log('PASS: Enrichment placeholder safety, DNC/TCPA litigator propagation & BatchData -> RealEstateAPI fallback');

  // 6. Custom domain digest branding + Portable HTTP app routes & CORS
  const ccBrand = resolveDigestBrand([], { app: 'click_contacts' }, {
    CLICK_CONTACTS_APP_URL: 'https://clickcontacts.com',
    CLICK_CONTACTS_FROM_EMAIL: 'hello@clickcontacts.com',
  });
  assert.strictEqual(ccBrand.appUrl, 'https://clickcontacts.com');
  assert.strictEqual(ccBrand.fromEmail, 'hello@clickcontacts.com');

  const aumBrand = resolveDigestBrand([], { vertical: 'financial_advisor' }, {
    CLICK_CONTACTS_APP_URL: 'https://clickcontacts.com',
    CLICK_CONTACTS_FROM_EMAIL: 'hello@clickcontacts.com',
  });
  assert.strictEqual(aumBrand.appUrl, 'https://theaumengine.web.app');
  assert.strictEqual(aumBrand.fromEmail, 'hello@theaumengine.com');

  const mockRepo = {
    isOperatorEmail: (e) => String(e).toLowerCase() === 'kosal@fin-tegration.com',
    async verifyCallerLeadAccess() {},
    async logAudit() {},
    async getClickAnalytics() { return { handoffs: [] }; },
  };
  const app = createPortableApp({
    repo: mockRepo,
    env: { PDL_API_KEY: 'pdl_live_abc' },
    verifyBearerToken: async (auth) => {
      if (auth === 'Bearer op') return { uid: 'op1', email: 'kosal@fin-tegration.com' };
      return { uid: 'u1', email: 'agent@example.com' };
    },
  });

  const nonOpReadiness = await app.handleRequest({
    method: 'GET',
    path: '/v1/admin/readiness',
    headers: { authorization: 'Bearer agent', origin: 'https://clickcontacts.com' },
  });
  assert.strictEqual(nonOpReadiness.status, 403);
  assert.strictEqual(nonOpReadiness.headers['Access-Control-Allow-Origin'], 'https://clickcontacts.com');

  const opReadiness = await app.handleRequest({
    method: 'GET',
    path: '/v1/admin/readiness',
    headers: { authorization: 'Bearer op', origin: 'https://www.clickcontacts.com' },
  });
  assert.strictEqual(opReadiness.status, 200);
  assert.strictEqual(opReadiness.headers['Access-Control-Allow-Origin'], 'https://www.clickcontacts.com');
  const opBody = JSON.parse(opReadiness.body);
  assert.strictEqual(opBody.ok, true);
  assert.strictEqual(opBody.capabilities.enrichmentWaterfall.pdl, true);

  const handoffRouteRes = await app.handleRequest({
    method: 'POST',
    path: '/v1/click-contracts/handoff',
    headers: { authorization: 'Bearer agent' },
    rawBody: JSON.stringify({ handoff: { id: 'cc_9', name: 'Test Lead' } }),
  });
  assert.strictEqual(handoffRouteRes.status, 200);
  assert.strictEqual(JSON.parse(handoffRouteRes.body).configured, false);

  const exportAdsRes = await exportAds({
    repo: mockRepo,
    env: {},
    caller: { uid: 'u1', email: 'agent@example.com' },
    data: { handoffs: [{ id: 'h1', email: 'a@b.com', estCommission: 10000 }], upload: true },
  });
  assert.strictEqual(exportAdsRes.configured, false);
  assert.strictEqual(exportAdsRes.apiUploadConfigured, false);

  const opCheck = await getIntegrationReadiness({
    repo: mockRepo,
    env: { GEMINI_API_KEY: 'gem_real_1234' },
    caller: { uid: 'op1', email: 'kosal@fin-tegration.com' },
  });
  assert.strictEqual(opCheck.capabilities.googleStack.geminiAi, true);

  // Confirm pushClickContractsHandoff handler works via direct export too
  const directPush = await pushClickContractsHandoff({
    repo: mockRepo,
    env: {},
    caller: { uid: 'u1', email: 'agent@example.com' },
    data: { handoff: { id: 'cc_direct', name: 'Direct Test' } },
  });
  assert.strictEqual(directPush.configured, false);

  console.log('PASS: Digest domain branding, Portable CORS for clickcontacts.com & /v1/admin/readiness RBAC');
  console.log('\nALL INTEGRATION WIRING VERIFICATION TESTS PASSED.');
}

run().catch(err => {
  console.error('FAIL:', err);
  process.exit(1);
});
