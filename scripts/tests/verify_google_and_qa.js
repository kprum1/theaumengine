'use strict';

const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
const vm     = require('vm');

const ADM_DIR = process.env.ADM_DIR || path.resolve(__dirname, '../..');
const CC_DIR  = process.env.CC_DIR  || path.resolve(__dirname, '../../../ClickContacts');
const HAS_CC_REPO = fs.existsSync(path.join(CC_DIR, 'index.html'));

const googleStack = require(path.join(ADM_DIR, 'functions/google_stack.js'));
const clickContracts = require(path.join(ADM_DIR, 'functions/click_contracts.js'));

async function testGoogleStack() {
  assert.strictEqual(googleStack._normalizePhoneE164('(952) 555-0142'), '+19525550142');
  assert.strictEqual(googleStack._normalizePhoneE164('16125550199'), '+16125550199');
  assert.strictEqual(
    googleStack._sha256Normalized('  Maya@Example.com '),
    googleStack._sha256Normalized('maya@example.com')
  );

  const origFetch = global.fetch;

  // 1. extractDealFromNotesWithGemini
  global.fetch = async (url) => {
    assert.ok(url.includes('generativelanguage.googleapis.com'));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                dealSide: 'Listing',
                commissionPct: 2.8,
                coOwner: 'Erik Lindqvist',
                estValueUsd: 2150000,
                timeline: '45 days',
                motivation: 'Downsizing after kids left for college',
                nextAction: 'Send CMA and listing agreement draft',
                clickContractsSummary: 'Seller wants to list 1840 Ferndale Rd W in 45 days at 2.8%.',
              }),
            }],
          },
        }],
      }),
    };
  };
  const extracted = await googleStack.extractDealFromNotesWithGemini({
    notes: 'Met Maya and Erik at Ferndale. Ready in 45 days at 2.8%.',
    prospect: { name: 'Maya Lindqvist', propertyAddress: '1840 Ferndale Rd W', homeValue: 2150000 },
    apiKey: 'fake-gemini-key',
  });
  assert.strictEqual(extracted.dealSide, 'Listing');
  assert.strictEqual(extracted.commissionPct, 2.8);
  assert.strictEqual(extracted.coOwner, 'Erik Lindqvist');
  assert.strictEqual(extracted.estValueUsd, 2150000);

  // 2. generateLocalAdCopyWithGemini enforces character caps
  global.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              headlines: ['Wayzata Luxury Listing Team That Exceeds Thirty Characters', 'Sell With Local Market Experts'],
              descriptions: ['Confidential valuation and off-market buyer matching for Wayzata waterfront homeowners ready to move this season.'],
              keywords: ['wayzata luxury realtor', 'sell lake minnetonka home'],
              callouts: ['Free Home Valuation', 'Local Lakefront Experts Here'],
            }),
          }],
        },
      }],
    }),
  });
  const adCopy = await googleStack.generateLocalAdCopyWithGemini({
    targetCity: 'Wayzata',
    targetState: 'MN',
    apiKey: 'fake-gemini-key',
  });
  assert.ok(adCopy.headlines.every(h => h.length <= 30), 'Headlines must be <= 30 chars');
  assert.ok(adCopy.descriptions.every(d => d.length <= 90), 'Descriptions must be <= 90 chars');
  assert.ok(adCopy.callouts.every(c => c.length <= 25), 'Callouts must be <= 25 chars');

  // 3. fetchStreetViewPreview fallbacks and success
  const svMissing = await googleStack.fetchStreetViewPreview({ address: '1840 Ferndale Rd W, Wayzata, MN' });
  assert.strictEqual(svMissing.configured, false);
  assert.strictEqual(svMissing.available, false);

  global.fetch = async (url) => {
    if (url.includes('/streetview/metadata')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: 'OK', pano_id: 'pano_abc123', date: '2025-08', location: { lat: 44.974, lng: -93.506 } }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'image/jpeg' },
      arrayBuffer: async () => Buffer.from('jpeg-bytes'),
    };
  };
  const svOk = await googleStack.fetchStreetViewPreview({ lat: 44.9742, lng: -93.5066, apiKey: 'fake-maps-key' });
  assert.strictEqual(svOk.available, true);
  assert.strictEqual(svOk.panoId, 'pano_abc123');
  assert.ok(svOk.imageDataUrl.startsWith('data:image/jpeg;base64,'));

  // 4. formatGoogleAdsDataManagerPayload
  const adsPayload = googleStack.formatGoogleAdsDataManagerPayload({
    customerId: '123-456-7890',
    handoffs: [{
      id: 'cc_1',
      name: 'Maya Lindqvist',
      email: 'Maya@Example.com',
      phone: '(952) 555-0142',
      stage: 'Closed',
      estCommission: 64500,
      attribution: { gclid: 'EAIaIQobChMI_test' },
      sentAt: '2026-12-05T18:00:00.000Z',
    }],
  });
  assert.strictEqual(adsPayload.eventCount, 1);
  assert.strictEqual(adsPayload.withClickIdCount, 1);
  assert.strictEqual(adsPayload.events[0].destination.operatingAccount.accountId, '1234567890');
  assert.strictEqual(adsPayload.events[0].destination.productDestinationId, 'Click Contracts Closed GCI');
  assert.ok(adsPayload.csv.includes('EAIaIQobChMI_test'));
  assert.ok(adsPayload.csv.includes(googleStack._sha256Normalized('maya@example.com')));

  global.fetch = origFetch;
  console.log('PASS: google_stack.js unit tests (4/4)');
}

async function testFrontendGoogleStackAndQa() {
  const html = fs.readFileSync(path.join(CC_DIR, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script\s+src="(js\/[^"?]+)(?:\?[^"]*)?"/g)].map(m => m[1]);
  assert.strictEqual(scripts.length, 15, `Expected 15 app scripts, got ${scripts.length}`);

  const storage = {};
  const elements = {};
  const bodyChildren = [];
  const makeEl = (id) => {
    const el = {
      _id: id,
      get id() { return this._id; },
      set id(v) { this._id = v; if (v) elements[v] = this; },
      innerHTML: '', textContent: '', innerText: '', value: '', style: {}, dataset: {},
      classList: {
        _s: new Set(),
        add(c) { this._s.add(c); },
        remove(c) { this._s.delete(c); },
        toggle(c, f) { if (f === undefined) { this._s.has(c) ? this._s.delete(c) : this._s.add(c); } else if (f) this._s.add(c); else this._s.delete(c); },
        contains(c) { return this._s.has(c); },
      },
      setAttribute() {}, getAttribute() { return ''; }, removeAttribute() {},
      addEventListener() {},
      appendChild(child) {
        if (child && child.id) elements[child.id] = child;
        if (this._id === 'body') bodyChildren.push(child);
        if (child && child.innerHTML) this.innerHTML += child.innerHTML;
      },
      remove() { if (this._id && elements[this._id] === this) delete elements[this._id]; },
      querySelectorAll() { return []; }, querySelector() { return null; }, focus() {},
    };
    if (id) elements[id] = el;
    return el;
  };
  ['main-content', 'mobile-topbar', 'toast-container', 'public-shell', 'app-shell', 'mining-status', 'cc-vertical-contacts', 'cc-vertical-analytics'].forEach(makeEl);

  const docObj = {
    documentElement: { dataset: {} },
    head: { appendChild() {} },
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
    URL, URLSearchParams,
    encodeURIComponent, decodeURIComponent, parseInt, parseFloat, isFinite, isNaN,
    setTimeout, clearTimeout,
    requestAnimationFrame: (fn) => { fn(); return 1; },
    localStorage: {
      getItem: (k) => (k in storage ? storage[k] : null),
      setItem: (k, v) => { storage[k] = String(v); },
      removeItem: (k) => { delete storage[k]; },
    },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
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
      functions: () => ({ httpsCallable: () => async () => ({ data: { leads: [], assignments: [] } }) }),
    },
  };
  sandbox.firebase.auth.GoogleAuthProvider = function () {};
  sandbox.firebase.firestore.FieldValue = { serverTimestamp: () => 'ts' };
  sandbox.window = sandbox;
  sandbox.window.open = () => {};
  sandbox.window.scrollTo = () => {};
  sandbox.window.location = { pathname: '/', hash: '', search: '?gclid=GCLID_TEST_123', hostname: 'click-contacts.web.app' };
  sandbox.window.addEventListener = () => {};

  const ctx = vm.createContext(sandbox);
  for (const rel of scripts) {
    vm.runInContext(fs.readFileSync(path.join(CC_DIR, rel), 'utf8'), ctx, { filename: rel });
  }

  // 1. GCLID capture + Territory Map page + Google Maps/Earth helpers
  assert.strictEqual(ctx.getAdAttribution().gclid, 'GCLID_TEST_123');
  ctx.navigate('territory-map');
  assert.ok(elements['main-content'].innerHTML.includes('Territory Equity Map'), 'Territory Equity Map page renders');
  assert.ok(elements['main-content'].innerHTML.includes('Equity Heatmap'), 'Equity Heatmap button renders');
  const approxCoords = ctx.getProspectCoords({ id: 'x1', city: 'Wayzata', state: 'MN' });
  assert.strictEqual(approxCoords.approximate, true);
  assert.ok(Math.abs(approxCoords.lat - 44.9742) < 0.05);
  assert.ok(ctx.haversineMiles(44.9742, -93.5066, 44.9742, -93.5066) === 0);
  assert.ok(ctx._buildGoogleMapsPlaceUrl({ propertyAddress: '1840 Ferndale Rd W', city: 'Wayzata', state: 'MN' }).includes('maps/search'));
  assert.ok(ctx._buildGoogleMapsPlaceUrl({ city: 'Wayzata', state: 'MN' }, { available: true, panoId: 'P1', location: { lat: 44.97, lng: -93.50 } }).includes('pano=P1'));
  assert.ok(ctx._buildGoogleEarthUrl({ lat: 44.9742, lng: -93.5066 }).includes('earth.google.com/web/@44.9742,-93.5066'));

  // 2. Per-prospect channel pins map (QA #1)
  const phoneOnly = { id: 'p_phone', firstName: 'Arthur', lastName: 'Whitaker', phone: '9525550101', email: '', nicheId: 're-high-equity', niche: 'High Equity' };
  const emailLead = { id: 'p_email', firstName: 'Maya', lastName: 'Lindqvist', phone: '9525550102', email: 'maya@example.com', nicheId: 're-high-equity', niche: 'High Equity' };
  const prospectsArr = vm.runInContext('PROSPECTS', ctx);
  prospectsArr.unshift(phoneOnly, emailLead);
  ctx.osInitForProspect('p_phone');
  ctx.osSwitchChannel('voicemail');
  ctx.osInitForProspect('p_email');
  assert.strictEqual(vm.runInContext('window._outreachState.channel', ctx), 'email');
  ctx.osInitForProspect('p_phone');
  assert.strictEqual(vm.runInContext('window._outreachState.channel', ctx), 'voicemail', 'Per-prospect channel pin must preserve voicemail on p_phone');

  // 3. saveAdvisorProfile preserves unrendered fields & saveSettingsBookingAndProfile clears link (QA #2)
  ctx.window._advisorProfile = {
    advisorType: 'Real Estate Team',
    licensedStates: ['MN', 'AZ'],
    serviceCapabilities: ['listing', 'relocation'],
    targetAUMBands: ['1m_plus'],
    firmName: 'Kerby & Cristina',
  };
  ctx.navigate('command-center');
  ctx.saveAdvisorProfile();
  assert.deepStrictEqual(ctx.window._advisorProfile.serviceCapabilities, ['listing', 'relocation']);
  assert.deepStrictEqual(ctx.window._advisorProfile.licensedStates, ['MN', 'AZ']);
  storage['aum_booking_link'] = 'https://calendly.com/demo';
  elements['ap-booking-link'] = makeEl('ap-booking-link');
  elements['ap-booking-link'].value = '';
  await ctx.saveSettingsBookingAndProfile();
  assert.strictEqual(storage['aum_booking_link'] || null, null, 'Clearing #ap-booking-link must clear stored link');

  // 4. pageEdIntake synchronous redirect (QA #4)
  storage['edConsentGiven'] = 'false';
  const redirectHtml = ctx.pageEdIntake();
  assert.ok(redirectHtml.includes('Client Intake Disclosure'), 'pageEdIntake must return disclosure synchronously');

  // 5. Click Analytics responsive ledger + Ads export
  ctx.sendToClickContracts('p_email');
  ctx.navigate('click-analytics');
  const caHtml = elements['main-content'].innerHTML;
  assert.ok(caHtml.includes('ca-scroll-hint'), 'Desktop narrow scroll hint renders');
  assert.ok(caHtml.includes('click-analytics-mobile-cards'), 'Mobile card ledger renders');
  assert.ok(caHtml.includes('Google Ads Data Manager Attribution'), 'Ads Data Manager card renders');

  // 6. Newly escaped XSS surfaces (Needs Attention, Meetings, Nurture, Snooze/Status/Send modals)
  const xssLead = {
    id: 'p_xss',
    firstName: '<img src=x onerror=alert(1)>',
    lastName: 'Evil',
    niche: '<b>Niche</b>',
    nicheId: 're-high-equity',
    city: '<svg/onload=alert(1)>',
    state: 'MN',
    status: 'Meeting Requested',
    priorityScore: 95,
    signals: { nextEvent: '<script>evil()</script>' },
  };
  prospectsArr.unshift(xssLead);
  ctx.navigate('command-center');
  assert.ok(!elements['main-content'].innerHTML.includes('<img src=x onerror=alert(1)>'), 'Needs Attention must escape display name');
  ctx.setActiveMeeting('p_xss');
  assert.ok(!elements['main-content'].innerHTML.includes('<img src=x onerror=alert(1)>'), 'Meetings must escape display name');
  ctx.navigate('nurture-booking');
  assert.ok(!elements['main-content'].innerHTML.includes('<img src=x onerror=alert(1)>'), 'Nurture board must escape display name');

  ctx.showSnoozeModal('p_xss');
  const snoozeModal = elements['snooze-modal'];
  assert.ok(snoozeModal && !snoozeModal.innerHTML.includes('<img src=x onerror=alert(1)>'), 'Snooze modal must escape display name');

  ctx.showStatusModal('p_xss');
  const statusModal = elements['status-modal'];
  assert.ok(statusModal && !statusModal.innerHTML.includes('<img src=x onerror=alert(1)>'), 'Status modal must escape display name');

  elements['draft-body'] = makeEl('draft-body');
  elements['draft-body'].innerText = 'Hi <img src=x onerror=alert(1)>';
  ctx.window._outreachState.prospectId = 'p_xss';
  ctx.showSendConfirmModal();
  const sendModal = elements['send-confirm-modal'];
  assert.ok(sendModal && !sendModal.innerHTML.includes('<img src=x onerror=alert(1)>'), 'Send confirm modal must escape draftText & name');

  // 7. Click Contracts prefill URL builder + Trial modal seat tiers + URL class
  assert.strictEqual(ctx.buildClickContractsHandoffUrl({ id: 'cc_1', name: 'Maya' }), 'https://clickcontracts.com');
  ctx.window.CLICK_CONTRACTS_PREFILL_ENABLED = true;
  const prefillUrl = ctx.buildClickContractsHandoffUrl({ id: 'cc_1', dealSide: 'Listing', name: 'Maya Lindqvist', propertyAddress: '1840 Ferndale Rd W', parcelId: '18-117', numericValue: 2150000 });
  assert.ok(prefillUrl.includes('cc_handoff_id=cc_1') && prefillUrl.includes('cc_side=Listing') && prefillUrl.includes('cc_value=2150000'));
  ctx.window.CLICK_CONTRACTS_PREFILL_ENABLED = false;

  ctx.openTrialModal();
  const trialOverlay = elements['trial-modal-overlay'];
  assert.ok(trialOverlay && trialOverlay.innerHTML.includes('value="solo"') && trialOverlay.innerHTML.includes('value="team"'), 'Trial modal includes Solo & Team checkout tiers');

  console.log('PASS: ClickContacts Google Stack + QA + XSS escaping tests (6/6)');
}

function testAssessorTrusteeFilter() {
  const src = fs.readFileSync(path.join(ADM_DIR, 'scripts/agent_assessor_miner.js'), 'utf8');
  const m = src.match(/const LLC_PATTERNS = (\/.*?\/i);/);
  assert.ok(m, 'LLC_PATTERNS regex found in agent_assessor_miner.js');
  const re = eval(m[1]);
  assert.strictEqual(re.test('CRAIG TR & LAREY TR'), true, 'Assessor filter must reject TR shorthand');
  assert.strictEqual(re.test('JOHN DOE TRUSTEE'), true, 'Assessor filter must reject TRUSTEE');
  assert.strictEqual(re.test('MAYA LINDQVIST'), false, 'Assessor filter must allow individual homeowner');
  console.log('PASS: Miner trustee filter tests (3/3)');
}

function testClickContractsWebhookAndTrialFlow() {
  const crypto = require('crypto');
  const secret = 'test_cc_secret_123';
  const bodyStr = JSON.stringify({
    ownerUid: 'u1',
    handoffId: 'cc_100',
    stage: 'Under Contract',
    externalDealId: 'deal_99',
    commissionPct: 3.2,
    numericValue: 2000000,
    clickContractsUrl: 'https://clickcontracts.com/deals/deal_99',
  });
  const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(bodyStr).digest('hex');
  assert.strictEqual(clickContracts.verifyClickContractsSignature(bodyStr, sig, secret), true);
  assert.strictEqual(clickContracts.verifyClickContractsSignature(bodyStr, 'sha256=' + '0'.repeat(64), secret), false);
  assert.strictEqual(clickContracts.verifyClickContractsSignature(bodyStr, sig, ''), false);

  const norm = clickContracts.normalizeClickContractsWebhookPayload(JSON.parse(bodyStr));
  assert.strictEqual(norm.stage, 'Under Contract');
  assert.strictEqual(norm.commissionPct, 3.2);
  assert.throws(() => clickContracts.normalizeClickContractsWebhookPayload({ ownerUid: 'u1', handoffId: 'cc_1', stage: 'Bogus' }), /Invalid stage/);

  const applied = clickContracts.applyClickContractsStageUpdate([
    { id: 'cc_100', prospectId: 'p1', stage: 'Sent to Click Contracts', numericValue: 2000000, commissionPct: 3.0, estCommission: 60000 },
  ], norm);
  assert.strictEqual(applied.matched, true);
  assert.strictEqual(applied.updatedRecord.stage, 'Under Contract');
  assert.strictEqual(applied.updatedRecord.estCommission, 64000);
  assert.strictEqual(applied.updatedRecord.externalDealId, 'deal_99');

  const unmatched = clickContracts.applyClickContractsStageUpdate([], norm);
  assert.strictEqual(unmatched.matched, false);

  console.log('PASS: click_contracts.js webhook & HMAC unit tests (5/5)');
}

(async () => {
  await testGoogleStack();
  if (HAS_CC_REPO) await testFrontendGoogleStackAndQa();
  else console.log('SKIP: ClickContacts frontend Google Stack + QA checks (sibling repo not present; covered in ClickContacts CI)');
  testAssessorTrusteeFilter();
  testClickContractsWebhookAndTrialFlow();
  console.log('\nALL GOOGLE STACK & QA TESTS PASSED.');
})().catch(err => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
