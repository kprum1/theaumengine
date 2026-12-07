'use strict';

const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
const vm     = require('vm');

const ADM_DIR = process.env.ADM_DIR || path.resolve(__dirname, '../..');
const CC_DIR  = process.env.CC_DIR  || path.resolve(__dirname, '../../../ClickContacts');
const HAS_CC_REPO = fs.existsSync(path.join(CC_DIR, 'index.html'));

const enrichment = require(path.join(ADM_DIR, 'functions/enrichment.js'));
const crm        = require(path.join(ADM_DIR, 'functions/crm.js'));
const digest     = require(path.join(ADM_DIR, 'functions/digest.js'));

async function testEnrichment() {
  // 1. Vertical inference
  const gisMeta = enrichment.inferVerticalMeta({
    nicheId: 'henrys',
    propertyAddress: '123 Lakeview Ave',
    homeValue: 1450000,
    source: 'HennepinCounty_GIS_$1M+_Homestead',
  });
  assert.strictEqual(gisMeta.vertical, 'real_estate');
  assert.deepStrictEqual(gisMeta.verticals.sort(), ['financial_advisor', 'real_estate']);
  assert.strictEqual(gisMeta.reNicheId, 're-high-equity');
  assert.strictEqual(gisMeta.dealSide, 'Listing');

  const faMeta = enrichment.inferVerticalMeta({
    nicheId: 'physicians',
    source: 'CMS_NPI',
  });
  assert.strictEqual(faMeta.vertical, 'financial_advisor');
  assert.deepStrictEqual(faMeta.verticals, ['financial_advisor']);

  // 2. Apollo skips dual-tagged henrys + re-high-equity residential deeds without B2B anchor
  const origFetch = global.fetch;
  let fetchCalled = 0;
  global.fetch = async () => { fetchCalled++; return { ok: true, status: 200, json: async () => ({}) }; };

  const skipDualRes = await enrichment.enrichWithApollo({
    firstName: 'Maya',
    lastName: 'Lindqvist',
    nicheId: 'henrys',
    reNicheId: 're-high-equity',
    city: 'Wayzata',
    state: 'MN',
  }, 'fake-apollo-key');
  assert.strictEqual(skipDualRes.matched, false);
  assert.ok(skipDualRes.skipped.includes('B2B anchor'));
  assert.strictEqual(fetchCalled, 0, 'Apollo should NOT be called for company-less residential deeds');

  // 3. Apollo surfaces 401 auth failure cleanly for B2B/relocation leads
  global.fetch = async () => ({
    ok: false,
    status: 401,
    json: async () => ({ error: 'Invalid API key' }),
  });
  const apolloAuthErr = await enrichment.enrichWithApollo({
    firstName: 'Jordan',
    lastName: 'Reed',
    nicheId: 're-relocation',
    company: 'Medtronic',
    title: 'SVP Strategy',
    city: 'Minneapolis',
    state: 'MN',
  }, 'bad-key');
  assert.strictEqual(apolloAuthErr.matched, false);
  assert.strictEqual(apolloAuthErr.status, 401);
  assert.strictEqual(apolloAuthErr.reason, 'apollo_auth_failed');

  // 4. PDL rejects name mismatch when no LinkedIn URL was provided
  global.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      likelihood: 5,
      data: {
        first_name: 'Completely',
        last_name: 'Different',
        emails: [{ address: 'wrong@gmail.com', current: true }],
      },
    }),
  });
  const pdlMismatch = await enrichment.enrichWithPDL({
    firstName: 'Maya',
    lastName: 'Lindqvist',
    city: 'Wayzata',
    state: 'MN',
    nicheId: 're-high-equity',
  }, 'pdl-key');
  assert.strictEqual(pdlMismatch.matched, false);
  assert.strictEqual(pdlMismatch.rejected, 'name_mismatch');

  // 5. Skip-trace cleanly skips when unconfigured
  const stSkip = await enrichment.enrichWithSkipTrace({
    firstName: 'Maya',
    lastName: 'Lindqvist',
    propertyAddress: '712 Ferndale Rd',
    city: 'Wayzata',
    state: 'MN',
  }, { batchDataKey: '', realEstateApiKey: '' });
  assert.strictEqual(stSkip.matched, false);
  assert.ok(stSkip.skipped.includes('No skip-trace API key'));

  // 6. BatchData skip-trace filters out DNC/TCPA numbers and prefers mobile
  global.fetch = async (url, init) => {
    assert.ok(url.includes('batchdata.com'));
    const body = JSON.parse(init.body);
    assert.strictEqual(body.requests[0].address.street, '712 Ferndale Rd');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        results: {
          data: [{
            persons: [{
              firstName: 'Maya',
              lastName: 'Lindqvist',
              phones: [
                { number: '6125550100', lineType: 'mobile', dncFlag: true, tcpaFlag: false },
                { number: '6125550199', lineType: 'landline', dncFlag: false, tcpaFlag: false },
                { number: '6125550123', lineType: 'mobile', dncFlag: false, tcpaFlag: false },
              ],
              emails: ['maya.lindqvist@example.com'],
            }],
          }],
        },
      }),
    };
  };
  const stBatch = await enrichment.enrichWithSkipTrace({
    firstName: 'Maya',
    lastName: 'Lindqvist',
    propertyAddress: '712 Ferndale Rd',
    city: 'Wayzata',
    state: 'MN',
    zip: '55391',
  }, { batchDataKey: 'bd-test' });
  assert.strictEqual(stBatch.matched, true);
  assert.strictEqual(stBatch.provider, 'batchdata');
  assert.strictEqual(stBatch.phone, '6125550123');
  assert.strictEqual(stBatch.email, 'maya.lindqvist@example.com');

  // 7. RealEstateAPI skip-trace adapter
  global.fetch = async (url, init) => {
    assert.ok(url.includes('realestateapi.com'));
    assert.strictEqual(init.headers['x-api-key'], 're-test');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          owner: { firstName: 'Arthur', lastName: 'Whitaker' },
          phones: [{ number: '9525550188', type: 'Mobile' }],
          emails: [{ address: 'arthur@whitaker.io' }],
        },
      }),
    };
  };
  const stReApi = await enrichment.enrichWithSkipTrace({
    firstName: 'Arthur',
    lastName: 'Whitaker',
    propertyAddress: '450 Minnetonka Blvd',
    city: 'Minnetonka',
    state: 'MN',
  }, { realEstateApiKey: 're-test' });
  assert.strictEqual(stReApi.matched, true);
  assert.strictEqual(stReApi.provider, 'realestateapi');
  assert.strictEqual(stReApi.phone, '9525550188');

  // 8. enrichLeadRecord drops dead-MX emails while retaining valid phone
  global.fetch = async (url) => {
    if (url.includes('peopledatalabs')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            first_name: 'Maya',
            last_name: 'Lindqvist',
            emails: [{ address: 'maya@dead-mx-domain.invalid', current: true }],
            phone_numbers: [{ number: '9525550142', type: 'mobile' }],
          },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const recDeadMx = await enrichment.enrichLeadRecord({
    firstName: 'Maya',
    lastName: 'Lindqvist',
    nicheId: 'henrys',
    reNicheId: 're-high-equity',
    city: 'Wayzata',
    state: 'MN',
  }, {
    apolloKey: 'ap',
    pdlKey: 'pdl',
    mxResolver: async () => [],
  });
  assert.strictEqual(recDeadMx.updated, true);
  assert.strictEqual(recDeadMx.fields.email, '');
  assert.strictEqual(recDeadMx.fields.phone, '9525550142');

  // 9. Address-only Carver County deed routes directly to Skip-Trace and backfills owner name
  let calledProviders = [];
  global.fetch = async (url) => {
    calledProviders.push(url);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        results: {
          data: [{
            persons: [{
              firstName: 'Claire',
              lastName: 'Mercer',
              phones: [{ number: '9525550177', lineType: 'mobile', dncFlag: false, tcpaFlag: false }],
              emails: ['claire@mercer.org'],
            }],
          }],
        },
      }),
    };
  };
  const carverRec = await enrichment.enrichLeadRecord({
    firstName: '',
    lastName: '',
    propertyAddress: '2530 Woods Dr',
    city: 'Victoria',
    state: 'MN',
    zip: '55386',
  }, {
    apolloKey: 'ap',
    pdlKey: 'pdl',
    batchDataKey: 'bd-key',
    mxResolver: async () => [{ exchange: 'mx.mercer.org', priority: 10 }],
  });
  assert.strictEqual(carverRec.updated, true);
  assert.strictEqual(calledProviders.length, 1);
  assert.ok(calledProviders[0].includes('batchdata.com'));
  assert.strictEqual(carverRec.fields.firstName, 'Claire');
  assert.strictEqual(carverRec.fields.lastName, 'Mercer');
  assert.strictEqual(carverRec.patch.firstName, 'Claire');
  assert.strictEqual(carverRec.patch.phone, '9525550177');
  assert.strictEqual(carverRec.patch.email, 'claire@mercer.org');

  global.fetch = origFetch;
  console.log('PASS: enrichment.js unit tests (9/9)');
}

async function testCrm() {
  // SSRF blocks
  for (const bad of [
    'http://hooks.zapier.com/test',
    'https://localhost/hook',
    'https://127.0.0.1/hook',
    'https://10.0.0.5/hook',
    'https://192.168.1.10/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://172.16.0.1/hook',
    'https://user:pass@example.com/hook',
  ]) {
    assert.throws(() => crm.assertSafeHttpsUrl(bad, 'URL'), /Invalid|https|credentials|allowed/);
  }
  assert.strictEqual(crm.assertSafeHttpsUrl('https://hooks.zapier.com/hooks/catch/123/', 'URL'), 'https://hooks.zapier.com/hooks/catch/123');

  const summary = crm.sanitizeCrmDocSummary({
    hubspot: { accessToken: 'pat-na1-supersecret-1234' },
    salesforce: { instanceUrl: 'https://test.my.salesforce.com', accessToken: '00D-token-abcd' },
    followupboss: { apiKey: 'fka_secret_9876' },
    webhook: { webhookUrl: 'https://hooks.zapier.com/123', webhookSecret: 'sec' },
  });
  assert.strictEqual(summary.hubspot.configured, true);
  assert.strictEqual(summary.hubspot.preview, '••••••1234');
  assert.strictEqual(summary.followupboss.preview, '••••••9876');
  assert.strictEqual(summary.webhook.hasSecret, true);

  const origFetch = global.fetch;
  const normalized = crm.normalizeLeadPayload({
    id: 'l1',
    firstName: 'Maya',
    lastName: 'Lindqvist',
    email: 'maya@example.com',
    phone: '9525550142',
    propertyAddress: '712 Ferndale Rd',
    city: 'Wayzata',
    state: 'MN',
    zip: '55391',
    homeValue: 2150000,
    dealSide: 'Listing',
    coOwner: 'Erik Lindqvist',
    propertyPid: '12-117-23-11-0004',
  });

  // HubSpot 409 duplicate handling
  global.fetch = async () => ({
    ok: false,
    status: 409,
    json: async () => ({ message: 'Contact already exists. Existing ID: 88219' }),
  });
  const hsDup = await crm.CRM_DISPATCH.hubspot(normalized, { accessToken: 'pat-test' });
  assert.strictEqual(hsDup.ok, true);
  assert.strictEqual(hsDup.duplicate, true);
  assert.strictEqual(hsDup.remoteId, '88219');

  // Follow Up Boss
  global.fetch = async (url, init) => {
    assert.ok(url.includes('followupboss.com'));
    const body = JSON.parse(init.body);
    assert.strictEqual(body.type, 'Seller Inquiry');
    assert.strictEqual(body.property.street, '712 Ferndale Rd');
    return { ok: true, status: 201, json: async () => ({ id: 'fub_1' }) };
  };
  const fubRes = await crm.CRM_DISPATCH.followupboss(normalized, { apiKey: 'fka_test' });
  assert.strictEqual(fubRes.ok, true);
  assert.strictEqual(fubRes.remoteId, 'fub_1');

  // Salesforce
  global.fetch = async (url) => {
    assert.ok(url.startsWith('https://myorg.my.salesforce.com/services/data/v59.0/sobjects/Lead'));
    return { ok: true, status: 201, json: async () => ({ id: '00Q123' }) };
  };
  const sfRes = await crm.CRM_DISPATCH.salesforce(normalized, { instanceUrl: 'https://myorg.my.salesforce.com/', accessToken: 'tok' });
  assert.strictEqual(sfRes.ok, true);
  assert.strictEqual(sfRes.remoteId, '00Q123');

  // Custom Webhook
  global.fetch = async (url, init) => {
    assert.strictEqual(init.headers['X-Webhook-Secret'], 'mysec');
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const whRes = await crm.CRM_DISPATCH.webhook(normalized, { webhookUrl: 'https://hooks.zapier.com/abc', webhookSecret: 'mysec' }, 'kprum1@gmail.com');
  assert.strictEqual(whRes.ok, true);

  global.fetch = origFetch;
  console.log('PASS: crm.js unit tests (6/6)');
}

function testDigest() {
  const reDigest = digest.buildDigestContent('Kerby', 'Saturday, Dec 5', [
    { event: 'outreach_sent', app: 'click-contacts' },
    { event: 'sent_to_click_contracts', app: 'click-contacts' },
  ], { vertical: 'real_estate' });
  assert.strictEqual(reDigest.brand.isClickContacts, true);
  assert.ok(reDigest.subject.includes('Click Contacts'));
  assert.ok(reDigest.html.includes('https://click-contacts.web.app'));
  assert.ok(reDigest.html.includes('#003A48'));
  assert.ok(reDigest.html.includes('Click Contracts'));
  assert.strictEqual(reDigest.stats.contractsSent, 1);

  const faDigest = digest.buildDigestContent('Jeremy', 'Saturday, Dec 5', [
    { event: 'outreach_sent' },
  ], { vertical: 'financial_advisor' });
  assert.strictEqual(faDigest.brand.isClickContacts, false);
  assert.ok(faDigest.subject.includes('The AUM Engine'));
  assert.ok(faDigest.html.includes('https://theaumengine.web.app'));
  console.log('PASS: digest.js branding tests (2/2)');
}

async function testClickContactsVm() {
  const appSrc = fs.readFileSync(path.join(CC_DIR, 'js/app.js'), 'utf8');
  const dupMatches = appSrc.match(/async function saveCrmProviderConfig/g) || [];
  assert.strictEqual(dupMatches.length, 1, 'Duplicate saveCrmProviderConfig must be removed');

  const html = fs.readFileSync(path.join(CC_DIR, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script\s+src="(js\/[^"?]+)(?:\?[^"]*)?"/g)].map(m => m[1]);
  assert.strictEqual(scripts.length, 15, `Expected 15 app scripts, got ${scripts.length}`);

  const storage = {};
  const elements = {};
  const makeEl = (id) => {
    if (!elements[id]) {
      elements[id] = {
        id, innerHTML: '', textContent: '', value: '', style: {}, dataset: {},
        classList: {
          _s: new Set(),
          add(c) { this._s.add(c); },
          remove(c) { this._s.delete(c); },
          toggle(c, f) { if (f === undefined) { this._s.has(c) ? this._s.delete(c) : this._s.add(c); } else if (f) this._s.add(c); else this._s.delete(c); },
          contains(c) { return this._s.has(c); },
        },
        setAttribute() {}, removeAttribute() {}, addEventListener() {}, appendChild(child) { if (child && child.innerHTML) this.innerHTML += child.innerHTML; }, remove() {}, querySelectorAll() { return []; }, querySelector() { return null; }, focus() {},
      };
    }
    return elements[id];
  };
  ['main-content', 'mobile-topbar', 'toast-container', 'public-shell', 'app-shell', 'mining-status', 'cc-vertical-contacts', 'cc-vertical-analytics'].forEach(makeEl);

  const docObj = {
    documentElement: { dataset: {} },
    body: makeEl('body'),
    readyState: 'complete',
    getElementById: (id) => elements[id] || null,
    createElement: (tag) => makeEl('_tmp_' + tag + '_' + Math.random()),
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: () => {},
  };

  const sandbox = {
    console,
    Math, Date, JSON, Set, Map, Array, Object, String, Number, Boolean, Promise, RegExp, Error,
    encodeURIComponent, decodeURIComponent, parseInt, parseFloat, isFinite, isNaN,
    setTimeout, clearTimeout,
    requestAnimationFrame: (fn) => { fn(); return 1; },
    localStorage: {
      getItem: (k) => (k in storage ? storage[k] : null),
      setItem: (k, v) => { storage[k] = String(v); },
      removeItem: (k) => { delete storage[k]; },
    },
    sessionStorage: {
      getItem: () => null, setItem: () => {}, removeItem: () => {},
    },
    navigator: { userAgent: 'Mozilla/5.0', platform: 'MacIntel', maxTouchPoints: 0, clipboard: { writeText: async () => {} } },
    document: docObj,
    window: null,
    firebase: {
      initializeApp: () => {},
      auth: () => ({ onAuthStateChanged: () => {}, currentUser: { uid: 'test-uid', email: 'demo@clickcontacts.com' } }),
      firestore: () => ({
        collection: () => ({
          doc: () => ({ get: async () => ({ exists: false }), set: async () => {}, update: async () => {}, collection: () => ({ doc: () => ({ get: async () => ({ exists: false }), set: async () => {} }) }) }),
          where: () => ({ where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }), orderBy: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }), limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
          add: async () => ({ id: 'doc1' }),
        }),
      }),
      functions: () => ({
        httpsCallable: () => async () => ({ data: { leads: [], assignments: [] } }),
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
    const code = fs.readFileSync(path.join(CC_DIR, rel), 'utf8');
    vm.runInContext(code, ctx, { filename: rel });
  }

  for (const page of ['command-center', 'lead-scoreboard', 'outreach-studio', 'meeting-prep', 'click-analytics', 'prospect-mine', 'nurture-booking', 'niche-mapping', 'settings', 'client-intake']) {
    ctx.navigate(page);
    assert.ok(elements['main-content'].innerHTML.length > 50, `Page ${page} rendered empty`);
  }

  // Test startMining() resolves cleanly without error
  await ctx.startMining();
  assert.ok(elements['mining-status'].innerHTML.includes('Territory sync complete'), 'startMining should complete cleanly');

  // Test XSS helpers & escaping in drawer/People
  assert.strictEqual(ctx.escapeHtml(`<img src=x onerror="alert('x')">`), '&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt;');
  assert.strictEqual(ctx.safeHref('javascript:alert(1)'), '#');
  assert.strictEqual(ctx.safeHref('data:text/html,<script>alert(1)</script>'), '#');
  assert.strictEqual(ctx.safeHref('https://linkedin.com/in/maya'), 'https://linkedin.com/in/maya');

  // Test ED_QUESTIONS_RE req8 fullName, dynamic CTA, XSS completion brief & disclaimer
  ctx.setVerticalPack('real_estate', true);
  assert.ok(vm.runInContext('ICP_CONFIG.messagingAngle', ctx).includes('property owners'), 'RE vertical sets RE messagingAngle');
  storage['edConsentGiven'] = 'false';
  ctx.navigate('ed-disclosure');
  assert.ok(elements['main-content'].innerHTML.includes('Start 8-Question Intake'), 'RE disclosure CTA must read 8-Question');
  storage['edConsentGiven'] = 'true';
  ctx._edIntakeInitialized = false;
  ctx.navigate('ed-intake');
  const qFields = ctx.EdIntakeEngine.questions.map(q => q.field);
  assert.ok(qFields.includes('fullName'), 'ED_QUESTIONS_RE must include fullName (req8)');
  for (const q of ctx.EdIntakeEngine.questions) {
    if (q.type === 'single') ctx.EdIntakeEngine.answer(q.options[0].value);
    else ctx.EdIntakeEngine.answer('<img src=x onerror=alert(1)> Claire');
  }
  const reProf = ctx.EdIntakeEngine.generateProfile();
  assert.strictEqual(reProf.fullName, '<img src=x onerror=alert(1)> Claire');
  const brief = ctx.generatePlanningBrief(reProf);
  assert.ok(brief.disclaimer.includes('Click Contacts'), 'RE brief disclaimer must use Click Contacts copy');
  assert.ok(!brief.disclaimer.includes('The AUM Engine'), 'RE brief disclaimer must not leak AUM Engine branding');
  ctx.navigate('ed-intake');
  const intakeHtml = elements['main-content'].innerHTML;
  assert.ok(intakeHtml.includes('&lt;img src=x onerror=alert(1)&gt; Claire'), 'Intake completion must escape and render client fullName');
  assert.ok(!intakeHtml.includes('<img src=x'), 'Intake completion must not render raw HTML');
  assert.ok(intakeHtml.includes('Click Contacts pre-contract preparation support brief'), 'Intake completion must show RE disclaimer');

  // Test Analytics GCI label (no duplicate "Estimated Est." or hardcoded "(3%)")
  ctx.navigate('click-analytics');
  const analyticsHtml = elements['main-content'].innerHTML;
  assert.ok(!analyticsHtml.includes('Estimated Est.'), 'Analytics must not repeat Estimated Est.');
  assert.ok(analyticsHtml.includes('Estimated GCI (By Deal %)'), 'Analytics RE card shows dynamic deal % label');

  // Test vertical switch updates messagingAngle & FA disclosure CTA reads 10-Question
  ctx.setVerticalPack('financial_advisor', true);
  assert.ok(!vm.runInContext('ICP_CONFIG.messagingAngle', ctx).includes('property owners'), 'FA vertical updates default messagingAngle');
  ctx.navigate('ed-disclosure');
  assert.ok(elements['main-content'].innerHTML.includes('Start 11-Question Intake'), 'FA disclosure CTA must match ED_QUESTIONS_LITE.length (11)');
  ctx.setVerticalPack('real_estate', true);
  assert.ok(vm.runInContext('ICP_CONFIG.messagingAngle', ctx).includes('property owners'), 'Switching back restores RE messagingAngle');

  // Test real OutreachController (ResearchAgent + StrategyAgent + _generateWithContext) across all CTA keys & email angles
  const pDemo = vm.runInContext('PROSPECTS[0]', ctx);
  const pMaya = vm.runInContext('PROSPECTS.find(p => p.firstName === "Maya") || PROSPECTS[0]', ctx);
  const realMayaCtx = vm.runInContext('ResearchAgent', ctx).gather(pMaya);
  const realMayaStrat = vm.runInContext('StrategyAgent', ctx).select(realMayaCtx, 'email', 'first_touch');
  const realMayaDraft = vm.runInContext('_generateWithContext', ctx)(pMaya, realMayaCtx, realMayaStrat, 'email', 'first_touch');
  realMayaDraft.variants.forEach(v => {
    assert.ok(!/Happy to a brief|glad to a brief|\bin send over\b/i.test(v.body), `Live StrategyAgent grammar glitch in Maya ${v.id}: ${v.body}`);
  });
  const realDemoCtx = vm.runInContext('ResearchAgent', ctx).gather(pDemo);
  for (const ctaKey of ['brief_intro_call', 'send_short_guide', 'compare_notes', 'reply_if_relevant', 'soft_permission']) {
    const ctaMeta = vm.runInContext(`CTA_PHRASES['${ctaKey}']`, ctx);
    for (const angle of ['re_equity_market', 're_estate_options', 're_investor_deal', 're_relaunch_plan', 're_relocation_concierge', 'executive_transition', 'exit_liquidity', 'general_niche_intro']) {
      for (const stage of ['first_touch', 'follow_up_1']) {
        const strat = {
          angle,
          angleLabel: angle,
          reason: 'test',
          cta: ctaKey,
          ctaLabel: ctaMeta.short,
          ctaFull: ctaMeta.full,
          ctaVerb: ctaMeta.verb,
          ctaNoun: ctaMeta.noun,
        };
        const res = vm.runInContext('_generateWithContext', ctx)(pDemo, realDemoCtx, strat, 'email', stage);
        res.variants.forEach(v => {
          assert.ok(!/Happy to a brief|glad to a brief|\bin send over\b/i.test(v.body), `Grammar glitch in ${angle}/${stage}/${v.id}/${ctaKey}: ${v.body}`);
        });
      }
    }
  }

  console.log('PASS: ClickContacts 15-module VM runtime + XSS + RE intake + audit regressions');
}

(async () => {
  await testEnrichment();
  await testCrm();
  testDigest();
  if (HAS_CC_REPO) await testClickContactsVm();
  else console.log('SKIP: ClickContacts frontend VM checks (sibling repo not present; covered in ClickContacts CI)');
  console.log('\nALL VERIFICATION TESTS PASSED.');
})().catch(err => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
