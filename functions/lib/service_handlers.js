'use strict';

const { inferVerticalMeta, enrichLeadRecord } = require('../enrichment');
const {
  CRM_DISPATCH,
  assertSafeHttpsUrl,
  normalizeLeadPayload,
  sanitizeCrmDocSummary,
} = require('../crm');
const {
  extractDealFromNotesWithGemini,
  generateLocalAdCopyWithGemini,
  fetchStreetViewPreview,
  formatGoogleAdsDataManagerPayload,
  uploadGoogleAdsConversions,
} = require('../google_stack');
const {
  verifyClickContractsSignature,
  normalizeClickContractsWebhookPayload,
  sendClickContractsOutboundHandoff,
} = require('../click_contracts');
const {
  isConfiguredSecret,
  getIntegrationReadinessReport,
} = require('./env_config');
const {
  buildCheckoutSessionParams,
  handleStripeWebhookEvent,
  createCustomerPortalSession,
} = require('./billing');
const {
  enforceRateLimit,
  assertActiveSeat,
} = require('./rate_limiter');
const {
  DEFAULT_RIPPLE_RADIUS_MILES,
  DEFAULT_MARKET_RATE_BPS,
  hasValidCoordPair,
  buildSuppressionLookup,
  isLeadSuppressedOrDnc,
  evaluateEquityAndRefiWindow,
  rankRippleRadarNeighbors,
} = require('./real_estate_intel');

function _getStripeClient(env = process.env, injected = null) {
  if (injected) return injected;
  const key = env.STRIPE_SECRET_KEY;
  if (!isConfiguredSecret(key)) return null;
  const stripeFactory = require('stripe');
  return stripeFactory(key.trim());
}

function _serviceError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function _applyCrmProviderUpdate(existing, data = {}) {
  const next = {
    hubspot:      { ...(existing.hubspot || {}) },
    salesforce:   { ...(existing.salesforce || {}) },
    followupboss: { ...(existing.followupboss || {}) },
    gohighlevel:  { ...(existing.gohighlevel || {}) },
    kvcore:       { ...(existing.kvcore || {}) },
    lofty:        { ...(existing.lofty || {}) },
    pipedrive:    { ...(existing.pipedrive || {}) },
    webhook:      { ...(existing.webhook || {}) },
    updatedAt:    new Date().toISOString(),
  };

  const setSimpleSecret = (key, field) => {
    if (data[key]?.clear) next[key] = {};
    else if (typeof data[key]?.[field] === 'string' && data[key][field].trim()) {
      next[key][field] = data[key][field].trim();
    }
  };

  setSimpleSecret('hubspot', 'accessToken');
  setSimpleSecret('followupboss', 'apiKey');
  setSimpleSecret('kvcore', 'apiToken');
  setSimpleSecret('lofty', 'apiKey');
  setSimpleSecret('pipedrive', 'apiToken');

  if (data.salesforce?.clear) {
    next.salesforce = {};
  } else if (data.salesforce) {
    if (typeof data.salesforce.instanceUrl === 'string' && data.salesforce.instanceUrl.trim()) {
      next.salesforce.instanceUrl = assertSafeHttpsUrl(data.salesforce.instanceUrl, 'Salesforce Instance URL');
    }
    if (typeof data.salesforce.accessToken === 'string' && data.salesforce.accessToken.trim()) {
      next.salesforce.accessToken = data.salesforce.accessToken.trim();
    }
  }

  if (data.gohighlevel?.clear) {
    next.gohighlevel = {};
  } else if (data.gohighlevel) {
    if (typeof data.gohighlevel.accessToken === 'string' && data.gohighlevel.accessToken.trim()) {
      next.gohighlevel.accessToken = data.gohighlevel.accessToken.trim();
    }
    if (typeof data.gohighlevel.locationId === 'string' && data.gohighlevel.locationId.trim()) {
      next.gohighlevel.locationId = data.gohighlevel.locationId.trim();
    }
  }

  if (data.webhook?.clear) {
    next.webhook = {};
  } else if (data.webhook) {
    if (typeof data.webhook.webhookUrl === 'string' && data.webhook.webhookUrl.trim()) {
      next.webhook.webhookUrl = assertSafeHttpsUrl(data.webhook.webhookUrl, 'Webhook URL');
    }
    if (typeof data.webhook.webhookSecret === 'string' && data.webhook.webhookSecret.trim()) {
      next.webhook.webhookSecret = data.webhook.webhookSecret.trim();
    }
  }

  return next;
}

async function saveCrmConfig({ repo, caller, data }) {
  await assertActiveSeat({ repo, caller });
  const existing = await repo.loadUserCrmSecrets(caller.uid);
  let next;
  try {
    next = _applyCrmProviderUpdate(existing, data || {});
  } catch (err) {
    throw _serviceError('invalid-argument', err.message);
  }
  await repo.saveUserCrmSecrets(caller.uid, next);
  return { ok: true, summary: sanitizeCrmDocSummary(next) };
}

async function getCrmStatus({ repo, caller }) {
  const docData = await repo.loadUserCrmSecrets(caller.uid);
  return { ok: true, summary: sanitizeCrmDocSummary(docData) };
}

async function syncLead({ repo, env = process.env, caller, data }) {
  await assertActiveSeat({ repo, caller });
  const { provider, masterLeadId, lead = {} } = data || {};
  const key = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  const handler = CRM_DISPATCH[key];
  if (!handler) {
    throw _serviceError('invalid-argument', `Unsupported CRM provider "${provider}".`);
  }

  const credsDoc = await repo.loadUserCrmSecrets(caller.uid);
  const providerCreds = credsDoc[key];
  if (!providerCreds || Object.keys(providerCreds).length === 0) {
    throw _serviceError('failed-precondition', `${key} is not configured in Settings yet.`);
  }

  await enforceRateLimit({ repo, caller, action: 'crm_sync', env });

  let serverLead = {};
  if (masterLeadId && typeof masterLeadId === 'string') {
    await repo.verifyCallerLeadAccess(caller.uid, caller.email, masterLeadId);
    const ml = await repo.getMasterLead(masterLeadId);
    if (ml) serverLead = { masterLeadId: ml.id, ...ml };
  }

  const mergedLead = normalizeLeadPayload({ ...serverLead, ...lead, masterLeadId: masterLeadId || lead.masterLeadId });
  try {
    const syncRes = await handler(mergedLead, providerCreds, caller.email);
    await repo.logAudit('crm_sync', {
      provider: key,
      ownerUid: caller.uid,
      masterLeadId: mergedLead.id || null,
      remoteId: syncRes.remoteId || null,
      agentId: 'syncLeadToCRM_v1',
      detail: syncRes.message,
    });
    return syncRes;
  } catch (err) {
    throw _serviceError('failed-precondition', err.message || 'CRM sync failed.');
  }
}

async function syncLeadsBulk({ repo, env = process.env, caller, data }) {
  await assertActiveSeat({ repo, caller });
  const { provider, contacts } = data || {};
  const key = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  const handler = CRM_DISPATCH[key];
  if (!handler) {
    throw _serviceError('invalid-argument', `Unsupported CRM provider "${provider}".`);
  }
  if (!Array.isArray(contacts)) {
    throw _serviceError('invalid-argument', 'contacts array is required.');
  }
  if (contacts.length > 50) {
    throw _serviceError('invalid-argument', 'Bulk CRM sync accepts at most 50 contacts per request.');
  }

  const credsDoc = await repo.loadUserCrmSecrets(caller.uid);
  const summary = sanitizeCrmDocSummary(credsDoc || {});
  const providerCreds = credsDoc?.[key];
  if (!providerCreds || !summary?.[key]?.configured) {
    const err = _serviceError('invalid-argument', 'CRM provider credentials not configured');
    err.unconfigured = true;
    err.status = 400;
    throw err;
  }

  await enforceRateLimit({ repo, caller, action: 'crm_sync', env });

  const suppressions = typeof repo.listSuppressionEntries === 'function'
    ? await repo.listSuppressionEntries({ callerUid: caller.uid, limit: 500 }).catch(() => [])
    : [];
  const suppressionLookup = buildSuppressionLookup(suppressions);
  const norm10 = (raw) => {
    const d = String(raw || '').replace(/\D/g, '');
    return (d.length === 11 && d.startsWith('1')) ? d.slice(1) : d;
  };
  const suppressedPhones10 = new Set();
  for (const s of suppressions) {
    if (s && s.phone) {
      const p10 = norm10(s.phone);
      if (p10.length >= 7) suppressedPhones10.add(p10);
    }
  }

  let synced = 0;
  let skippedDnc = 0;
  let failed = 0;
  const results = [];

  for (const item of contacts) {
    if (!item || typeof item !== 'object') {
      failed++;
      results.push({ masterLeadId: null, ok: false, error: 'Invalid contact payload' });
      continue;
    }
    const rawLead = (item.lead && typeof item.lead === 'object' && !Array.isArray(item.lead)) ? item.lead : item;
    const rawMid = item.masterLeadId || item.contactId || rawLead.masterLeadId || null;
    const masterLeadId = (typeof rawMid === 'string' && rawMid.trim())
      ? rawMid.trim().replace(/^(?:fs_|al_|aws_)/, '')
      : null;

    if (
      isLeadSuppressedOrDnc(rawLead, item, suppressionLookup) ||
      (rawLead.phone && suppressedPhones10.has(norm10(rawLead.phone)))
    ) {
      skippedDnc++;
      results.push({ masterLeadId: masterLeadId || rawLead.id || null, ok: false, skippedDnc: true, reason: 'dnc' });
      continue;
    }

    let serverLead = {};
    if (masterLeadId) {
      try {
        await repo.verifyCallerLeadAccess(caller.uid, caller.email, masterLeadId);
        const ml = typeof repo.getMasterLead === 'function' ? await repo.getMasterLead(masterLeadId) : null;
        if (ml) {
          if (
            isLeadSuppressedOrDnc(ml, null, suppressionLookup) ||
            (ml.phone && suppressedPhones10.has(norm10(ml.phone)))
          ) {
            skippedDnc++;
            results.push({ masterLeadId, ok: false, skippedDnc: true, reason: 'dnc' });
            continue;
          }
          serverLead = { masterLeadId: ml.id || masterLeadId, ...ml };
        }
      } catch (accessErr) {
        failed++;
        results.push({ masterLeadId, ok: false, error: accessErr?.message || 'Access denied for contact.' });
        continue;
      }
    }

    const mergedLead = normalizeLeadPayload({
      ...serverLead,
      ...rawLead,
      masterLeadId: masterLeadId || rawLead.masterLeadId || null,
    });
    if (
      isLeadSuppressedOrDnc(mergedLead, null, suppressionLookup) ||
      (mergedLead.phone && suppressedPhones10.has(norm10(mergedLead.phone)))
    ) {
      skippedDnc++;
      results.push({ masterLeadId: mergedLead.id || null, ok: false, skippedDnc: true, reason: 'suppression_registry' });
      continue;
    }

    try {
      const syncRes = await handler(mergedLead, providerCreds, caller.email);
      synced++;
      results.push({
        masterLeadId: mergedLead.id || null,
        ok: true,
        remoteId: syncRes?.remoteId || null,
      });
    } catch (err) {
      failed++;
      results.push({
        masterLeadId: mergedLead.id || null,
        ok: false,
        error: err?.message || 'CRM sync failed.',
      });
    }
  }

  await repo.logAudit('crm_bulk_sync', {
    provider: key,
    ownerUid: caller.uid,
    requested: contacts.length,
    synced,
    skippedDnc,
    failed,
    agentId: 'syncLeadsToCRMBulk_v1',
    detail: `Bulk CRM sync (${key}): ${synced} synced, ${skippedDnc} skipped DNC, ${failed} failed`,
  });

  return {
    ok: true,
    provider: key,
    synced,
    skippedDnc,
    failed,
    results,
  };
}

async function enrichLead({ repo, env = process.env, caller, data }) {
  await assertActiveSeat({ repo, caller });
  const { masterLeadId, force, includePropertyDetails } = data || {};
  if (!masterLeadId || typeof masterLeadId !== 'string') {
    throw _serviceError('invalid-argument', 'masterLeadId is required.');
  }
  await repo.verifyCallerLeadAccess(caller.uid, caller.email, masterLeadId);

  const leadData = await repo.getMasterLead(masterLeadId);
  if (!leadData) {
    throw _serviceError('not-found', 'Contact not found.');
  }

  const isOperator = repo.isOperatorEmail(caller.email);
  const isPropertyLead = Boolean(
    leadData.propertyAddress || leadData.address || leadData.propertyPid || leadData.vertical === 'real_estate'
  );
  const hasPropertyProvider = Boolean(
    isConfiguredSecret(env.BATCHDATA_API_KEY) ||
    isConfiguredSecret(env.REALESTATEAPI_KEY) ||
    isConfiguredSecret(env.RENTCAST_API_KEY)
  );
  const wantPropertyDetails = includePropertyDetails !== false && isPropertyLead;
  const needsPropertyDetails = wantPropertyDetails && hasPropertyProvider && (!leadData.sqft || (force && isOperator));

  if (leadData.email && leadData.phone && !needsPropertyDetails && !(force && isOperator)) {
    return {
      ok: true,
      updated: false,
      alreadyComplete: true,
      fields: {
        email: leadData.email,
        phone: leadData.phone,
        linkedInUrl: leadData.linkedInUrl || '',
        ...(leadData.sqft ? { sqft: leadData.sqft } : {}),
        ...(leadData.beds ? { beds: leadData.beds } : {}),
        ...(leadData.baths ? { baths: leadData.baths } : {}),
        ...(leadData.lotAcres ? { lotAcres: leadData.lotAcres } : {}),
        ...(leadData.buildYear ? { buildYear: leadData.buildYear } : {}),
      },
      providers: [],
    };
  }

  await enforceRateLimit({ repo, caller, action: 'enrich_lead', env });

  const result = await enrichLeadRecord(leadData, {
    apolloKey: env.APOLLO_API_KEY,
    pdlKey: env.PDL_API_KEY,
    batchDataKey: env.BATCHDATA_API_KEY,
    realEstateApiKey: env.REALESTATEAPI_KEY,
    rentCastKey: env.RENTCAST_API_KEY,
    includePropertyDetails: wantPropertyDetails,
    forcePropertyDetails: Boolean(force && isOperator && wantPropertyDetails),
  });
  const dncHit = (result.providers || []).find(p => p && (p.litigator === true || p.dnc === true));
  if (dncHit) {
    const dncReason = dncHit.litigator ? 'tcpa_litigator' : 'federal_dnc';
    if (typeof repo.addSuppressionEntry === 'function') {
      await repo.addSuppressionEntry({
        callerUid: caller.uid,
        callerEmail: caller.email,
        data: {
          masterLeadId,
          phone: result.fields?.phone || leadData.phone || null,
          email: result.fields?.email || leadData.email || null,
          reason: dncReason,
        },
      }).catch(() => {});
    }
    await repo.patchMasterLead(masterLeadId, {
      doNotContact: true,
      suppressed: true,
      suppressionReason: dncReason,
      updatedAt: new Date().toISOString(),
    });
    return {
      ok: true,
      updated: false,
      dncFlagged: true,
      dncReason,
      skipped: dncReason,
      fields: result.fields || {},
      providers: (result.providers || []).map(p => ({
        provider: p.provider,
        matched: Boolean(p.matched),
        skipped: p.skipped || null,
        status: p.status || null,
        reason: p.reason || p.rejected || null,
        ...(p.dnc ? { dnc: true } : {}),
        ...(p.litigator ? { litigator: true } : {}),
      })),
    };
  }

  if (result.updated && result.patch) {
    await repo.patchMasterLead(masterLeadId, result.patch);
    await repo.logAudit('lead_enriched', {
      masterLeadId,
      ownerUid: caller.uid,
      sources: result.patch.enrichmentSources || [],
      agentId: 'enrichLeadOnDemand_v1',
      detail: `Enriched via ${(result.patch.enrichmentSources || []).join(', ') || 'none'}`,
    });
  }

  return {
    ok: true,
    updated: result.updated,
    skipped: result.skipped || null,
    fields: result.fields || {},
    providers: (result.providers || []).map(p => ({
      provider: p.provider,
      matched: Boolean(p.matched),
      skipped: p.skipped || null,
      status: p.status || null,
      reason: p.reason || p.rejected || null,
      ...(p.dnc ? { dnc: true } : {}),
      ...(p.litigator ? { litigator: true } : {}),
    })),
  };
}

async function extractDeal({ repo, env, caller, data }) {
  await assertActiveSeat({ repo, caller });
  const { notes, prospect = {}, masterLeadId = null } = data || {};
  await repo.verifyCallerLeadAccess(caller.uid, caller.email, masterLeadId);
  await enforceRateLimit({ repo, caller, action: 'gemini_extract', env });
  try {
    const extracted = await extractDealFromNotesWithGemini({
      notes,
      prospect,
      apiKey: env.GEMINI_API_KEY,
    });
    return { ok: true, extracted };
  } catch (err) {
    throw _serviceError('failed-precondition', err.message || 'Gemini deal extraction failed.');
  }
}

async function generateAdCopy({ repo = null, env, caller = null, data }) {
  if (repo && caller) {
    await assertActiveSeat({ repo, caller });
    await enforceRateLimit({ repo, caller, action: 'gemini_ad_copy', env });
  }
  const { targetCity, targetState, nicheName, avgDealValue, conversionNote } = data || {};
  try {
    const adCopy = await generateLocalAdCopyWithGemini({
      targetCity,
      targetState,
      nicheName,
      avgDealValue,
      conversionNote,
      apiKey: env.GEMINI_API_KEY,
    });
    return { ok: true, adCopy };
  } catch (err) {
    throw _serviceError('failed-precondition', err.message || 'Gemini ad copy generation failed.');
  }
}

async function getStreetView({ repo, env, caller, data }) {
  await assertActiveSeat({ repo, caller });
  const { lat, lng, address, masterLeadId = null, size } = data || {};
  await repo.verifyCallerLeadAccess(caller.uid, caller.email, masterLeadId);
  await enforceRateLimit({ repo, caller, action: 'street_view', env });
  try {
    return await fetchStreetViewPreview({
      lat,
      lng,
      address,
      size,
      apiKey: env.GOOGLE_MAPS_API_KEY,
    });
  } catch (err) {
    throw _serviceError('failed-precondition', err.message || 'Street View lookup failed.');
  }
}

async function exportAds({ repo, env, caller, data }) {
  const { handoffs, customerId, conversionActionMap, upload = false, validateOnly = false } = data || {};
  let rows = Array.isArray(handoffs) ? handoffs : null;
  if (!rows) {
    const ca = await repo.getClickAnalytics(caller.uid);
    rows = ca.handoffs || [];
  }
  const mergedActionMap = {
    ...(env.GOOGLE_ADS_ACTION_HANDOFF ? { 'Sent to Click Contracts': env.GOOGLE_ADS_ACTION_HANDOFF } : {}),
    ...(env.GOOGLE_ADS_ACTION_UNDER_CONTRACT ? { 'Under Contract': env.GOOGLE_ADS_ACTION_UNDER_CONTRACT } : {}),
    ...(env.GOOGLE_ADS_ACTION_CLOSED ? { 'Closed': env.GOOGLE_ADS_ACTION_CLOSED } : {}),
    ...(conversionActionMap || {}),
  };
  const resolvedCustomerId = customerId || env.GOOGLE_ADS_CUSTOMER_ID || '';
  const apiUploadConfigured = Boolean(
    isConfiguredSecret(env.GOOGLE_ADS_DEVELOPER_TOKEN) &&
    isConfiguredSecret(env.GOOGLE_ADS_CLIENT_ID) &&
    isConfiguredSecret(env.GOOGLE_ADS_CLIENT_SECRET) &&
    isConfiguredSecret(env.GOOGLE_ADS_REFRESH_TOKEN) &&
    String(resolvedCustomerId).replace(/\D/g, '')
  );

  if (upload) {
    await assertActiveSeat({ repo, caller });
    try {
      const uploadRes = await uploadGoogleAdsConversions({
        handoffs: rows,
        customerId: resolvedCustomerId,
        loginCustomerId: env.GOOGLE_ADS_LOGIN_CUSTOMER_ID || '',
        developerToken: env.GOOGLE_ADS_DEVELOPER_TOKEN || '',
        clientId: env.GOOGLE_ADS_CLIENT_ID || '',
        clientSecret: env.GOOGLE_ADS_CLIENT_SECRET || '',
        refreshToken: env.GOOGLE_ADS_REFRESH_TOKEN || '',
        conversionActionMap: mergedActionMap,
        validateOnly: Boolean(validateOnly),
      });
      if (uploadRes.uploaded) {
        await repo.logAudit('google_ads_conversions_uploaded', {
          ownerUid: caller.uid,
          uploadedCount: uploadRes.uploadedCount || 0,
          validateOnly: Boolean(validateOnly),
          agentId: 'exportAdsConversions_v2',
          detail: `Uploaded ${uploadRes.uploadedCount || 0} conversion(s) to Google Ads Data Manager API`,
        });
      }
      return {
        ...uploadRes,
        apiUploadConfigured: Boolean(uploadRes.configured),
      };
    } catch (err) {
      throw _serviceError('failed-precondition', err.message || 'Google Ads API conversion upload failed.');
    }
  }

  const formatted = formatGoogleAdsDataManagerPayload({
    handoffs: rows,
    customerId: resolvedCustomerId,
    conversionActionMap: mergedActionMap,
  });
  return {
    ok: true,
    apiUploadConfigured,
    ...formatted,
  };
}

async function pushClickContractsHandoff({ repo, env, caller, data }) {
  await assertActiveSeat({ repo, caller });
  const { handoff } = data || {};
  if (!handoff || typeof handoff !== 'object') {
    throw _serviceError('invalid-argument', 'handoff payload is required.');
  }
  if (handoff.masterLeadId && typeof handoff.masterLeadId === 'string') {
    await repo.verifyCallerLeadAccess(caller.uid, caller.email, handoff.masterLeadId);
  }
  const secret = isConfiguredSecret(env.CLICK_CONTRACTS_OUTBOUND_SECRET)
    ? env.CLICK_CONTRACTS_OUTBOUND_SECRET
    : (env.CLICK_CONTRACTS_WEBHOOK_SECRET || '');
  try {
    const res = await sendClickContractsOutboundHandoff({
      handoff,
      ownerUid: caller.uid,
      ownerEmail: caller.email,
      webhookUrl: env.CLICK_CONTRACTS_OUTBOUND_WEBHOOK_URL || '',
      secret,
    });
    if (res.delivered) {
      await repo.logAudit('click_contracts_outbound_push', {
        ownerUid: caller.uid,
        handoffId: handoff.id || null,
        prospectId: handoff.prospectId || null,
        externalDealId: res.externalDealId || null,
        agentId: 'pushClickContractsHandoff_v1',
        detail: `Pushed signed handoff ${handoff.id || handoff.prospectId || ''} to Click Contracts`,
      });
    }
    return res;
  } catch (err) {
    throw _serviceError('failed-precondition', err.message || 'Click Contracts outbound push failed.');
  }
}

async function getIntegrationReadiness({ repo, env, caller }) {
  if (!repo.isOperatorEmail(caller.email)) {
    throw _serviceError('permission-denied', 'Operator access required.');
  }
  return {
    ok: true,
    ...getIntegrationReadinessReport(env),
  };
}

async function searchLeads({ repo, caller, data }) {
  const { query, vertical, limit } = data || {};
  if (typeof query !== 'string' || query.trim().length < 2) {
    throw _serviceError('invalid-argument', 'Search query must be at least 2 characters.');
  }
  return repo.searchMasterLeads({
    callerUid: caller.uid,
    callerEmail: caller.email,
    query: query.trim(),
    vertical,
    limit,
  });
}

async function handleClickContractsWebhook({ repo, env, rawBody, signatureHeader, body }) {
  const webhookSecret = env.CLICK_CONTRACTS_WEBHOOK_SECRET;
  if (!isConfiguredSecret(webhookSecret)) {
    return { status: 503, body: { error: 'CLICK_CONTRACTS_WEBHOOK_SECRET not configured yet in functions/.env' } };
  }
  if (!verifyClickContractsSignature(rawBody || JSON.stringify(body || {}), signatureHeader, webhookSecret)) {
    return { status: 401, body: { error: 'Invalid webhook signature' } };
  }
  let update;
  try {
    update = normalizeClickContractsWebhookPayload(body || {});
  } catch (err) {
    return { status: 400, body: { error: err.message } };
  }

  const result = await repo.applyClickContractsWebhook(update);
  if (!result.matched) {
    return { status: 404, body: { error: 'Matching Click Contracts handoff record not found' } };
  }

  await Promise.all([
    repo.logFunnelEvent({
      event: 'click_contracts_stage_synced',
      advisorUid: update.ownerUid,
      prospectId: result.updatedRecord.prospectId || null,
      stage: update.stage,
      externalDealId: update.externalDealId || null,
      app: 'click-contacts',
    }),
    repo.logAudit('click_contracts_webhook', {
      ownerUid: update.ownerUid,
      handoffId: result.updatedRecord.id || null,
      stage: update.stage,
      externalDealId: update.externalDealId || null,
      agentId: 'clickContractsWebhook_v1',
      detail: `Synced Click Contracts stage -> ${update.stage}`,
    }),
  ]);

  return { status: 200, body: { ok: true, handoff: result.updatedRecord } };
}

// ── Portable Billing Handlers (Checkout, Portal, Webhook) ──────────────────
async function createCheckoutSession({ env = process.env, body = {}, originHeader = '', stripeClient = null }) {
  const client = _getStripeClient(env, stripeClient);
  if (!client) {
    return { status: 503, body: { error: 'Stripe not configured — set STRIPE_SECRET_KEY in environment' } };
  }
  try {
    const sessionParams = await buildCheckoutSessionParams({
      stripeClient: client,
      body: body || {},
      originHeader,
      env,
    });
    const session = await client.checkout.sessions.create(sessionParams);
    return {
      status: 200,
      body: { ok: true, url: session.url, sessionId: session.id, mode: sessionParams.mode },
    };
  } catch (err) {
    return { status: 500, body: { error: err?.message || 'Unable to create Stripe Checkout session.' } };
  }
}

async function createBillingPortal({ repo, env = process.env, caller, data = {}, stripeClient = null }) {
  const client = _getStripeClient(env, stripeClient);
  if (!client) {
    throw _serviceError('failed-precondition', 'Stripe billing portal is not active yet.');
  }
  try {
    return await createCustomerPortalSession({
      stripeClient: client,
      repo,
      caller,
      data: data || {},
      env,
    });
  } catch (err) {
    if (err?.code) throw err;
    throw _serviceError('failed-precondition', err?.message || 'Unable to open Stripe Billing Portal.');
  }
}

async function handleStripeWebhook({ repo, env = process.env, rawBody = '', signatureHeader = '', stripeClient = null, logger = console }) {
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET;
  const client = _getStripeClient(env, stripeClient);
  if (!client || !isConfiguredSecret(webhookSecret)) {
    return { status: 503, body: { error: 'Stripe webhook not configured yet' } };
  }
  if (!signatureHeader) {
    return { status: 400, body: { error: 'Missing Stripe-Signature header' } };
  }
  let event;
  try {
    event = client.webhooks.constructEvent(rawBody, signatureHeader, webhookSecret.trim());
  } catch (err) {
    return { status: 400, body: { error: `Webhook Error: ${err.message}` } };
  }
  try {
    const res = await handleStripeWebhookEvent({ event, repo, logger });
    return { status: 200, body: { ok: true, ...res } };
  } catch (err) {
    logger.error('[StripeWebhook] Event processing error:', err?.message || err);
    return { status: 200, body: { ok: true, warning: 'Event logged with processing error' } };
  }
}

// ── Portable Assignment, Workspace, Settings & Outcomes Handlers ───────────
async function listAssignments({ repo, caller, data = {} }) {
  const assignments = await repo.listAssignments({
    callerUid: caller.uid,
    callerEmail: caller.email,
    limit: data.limit,
  });
  return { ok: true, assignments, count: assignments.length };
}

async function createAssignment({ repo, caller, data = {} }) {
  const assignment = await repo.createAssignment({
    callerUid: caller.uid,
    callerEmail: caller.email,
    data: data || {},
  });
  return { ok: true, assignment };
}

async function updateAssignment({ repo, caller, assignmentId, data = {} }) {
  const assignment = await repo.updateAssignment({
    callerUid: caller.uid,
    callerEmail: caller.email,
    assignmentId,
    patch: data || {},
  });
  return { ok: true, assignment };
}

async function getWorkspace({ repo, caller }) {
  const workspace = await repo.getWorkspace({ callerUid: caller.uid });
  return { ok: true, ...workspace };
}

async function saveWorkspaceDoc({ repo, caller, docName, data = {} }) {
  return repo.saveWorkspaceDoc({
    callerUid: caller.uid,
    docName,
    data: data || {},
  });
}

async function getSettings({ repo, caller }) {
  const settings = await repo.getAdvisorSettings({ callerUid: caller.uid });
  return { ok: true, settings };
}

async function saveSettings({ repo, caller, data = {} }) {
  const settings = await repo.saveAdvisorSettings({
    callerUid: caller.uid,
    data: data || {},
  });
  return { ok: true, settings };
}

async function listOutcomes({ repo, caller, data = {} }) {
  const outcomes = await repo.listOutreachOutcomes({
    callerUid: caller.uid,
    limit: data.limit,
  });
  return { ok: true, outcomes, count: outcomes.length };
}

async function createOutcome({ repo, caller, data = {} }) {
  const outcome = await repo.createOutreachOutcome({
    callerUid: caller.uid,
    data: data || {},
  });
  return { ok: true, outcome };
}

// ── TCPA / DNC Contact Suppression ─────────────────────────────────────────
async function suppressContact({ repo, caller, data = {} }) {
  const { masterLeadId, prospectId, assignmentId, phone, email, reason, notes } = data || {};
  if (!masterLeadId && !prospectId && !phone && !email) {
    throw _serviceError('invalid-argument', 'Provide at least a prospectId, masterLeadId, phone, or email to suppress.');
  }
  if (masterLeadId && typeof masterLeadId === 'string') {
    await repo.verifyCallerLeadAccess(caller.uid, caller.email, masterLeadId);
  }
  const entry = await repo.addSuppressionEntry({
    callerUid: caller.uid,
    callerEmail: caller.email,
    data: { masterLeadId, prospectId, assignmentId, phone, email, reason, notes },
  });
  await repo.logAudit('tcpa_dnc_suppressed', {
    ownerUid: caller.uid,
    suppressionId: entry.id,
    masterLeadId: entry.masterLeadId,
    prospectId: entry.prospectId,
    reason: entry.reason,
    agentId: 'suppressContact_v1',
    detail: `Suppressed contact (${entry.reason})`,
  });
  return { ok: true, suppression: entry };
}

async function listSuppressed({ repo, caller, data = {} }) {
  const items = await repo.listSuppressionEntries({
    callerUid: caller.uid,
    limit: data.limit,
  });
  return { ok: true, suppressions: items, count: items.length };
}

async function clearSuppression({ repo, caller, data = {} }) {
  const { suppressionId, id, masterLeadId, prospectId, assignmentId, phone, email } = data || {};
  if (!suppressionId && !id && !masterLeadId && !prospectId && !assignmentId && !phone && !email) {
    throw _serviceError('invalid-argument', 'Provide at least a prospectId, masterLeadId, assignmentId, suppressionId, phone, or email to clear suppression.');
  }
  if (masterLeadId && typeof masterLeadId === 'string') {
    await repo.verifyCallerLeadAccess(caller.uid, caller.email, masterLeadId);
  }
  const cleared = await repo.removeSuppressionEntry({
    uid: caller.uid,
    callerEmail: caller.email,
    suppressionId: suppressionId || id || null,
    prospectId,
    masterLeadId,
    assignmentId,
    phone,
    email,
  });
  return { ok: true, ...cleared };
}

// ── Real Estate Intelligence: Ripple Radar & Equity / Refi Scanner ─────────
async function _loadCallerRealEstateIntelScope({ repo, caller }) {
  const [callerData, suppressions] = await Promise.all([
    repo.getLeadsForCaller({
      callerUid: caller.uid,
      callerEmail: caller.email,
      advisorMode: true,
      vertical: 'real_estate',
    }),
    typeof repo.listSuppressionEntries === 'function'
      ? repo.listSuppressionEntries({ callerUid: caller.uid, limit: 500 }).catch(() => [])
      : Promise.resolve([]),
  ]);
  const leads = Array.isArray(callerData?.leads) ? callerData.leads : [];
  const assignments = Array.isArray(callerData?.assignments) ? callerData.assignments : [];
  const assignmentsByLeadId = new Map();
  for (const a of assignments) {
    if (a?.masterLeadId && !assignmentsByLeadId.has(a.masterLeadId)) {
      assignmentsByLeadId.set(a.masterLeadId, a);
    }
  }
  return {
    leads,
    assignmentsByLeadId,
    suppressionLookup: buildSuppressionLookup(suppressions),
  };
}

async function runRippleRadar({ repo, caller, data = {} }) {
  await assertActiveSeat({ repo, caller });
  const {
    anchorLat,
    anchorLng,
    anchorContactId = null,
    masterLeadId = null,
    radiusMiles = DEFAULT_RIPPLE_RADIUS_MILES,
    maxResults = 50,
    marketRateBps,
  } = data || {};
  if (!hasValidCoordPair(anchorLat, anchorLng)) {
    throw _serviceError('invalid-argument', 'Valid anchorLat and anchorLng are required for Ripple Radar.');
  }
  const safeRadius = Math.max(0.1, Math.min(5.0, Number(radiusMiles) || DEFAULT_RIPPLE_RADIUS_MILES));
  const safeMax = Math.max(1, Math.min(100, Number(maxResults) || 50));
  const { leads, assignmentsByLeadId, suppressionLookup } = await _loadCallerRealEstateIntelScope({ repo, caller });
  const radar = rankRippleRadarNeighbors({
    anchorLat,
    anchorLng,
    anchorContactId: anchorContactId || masterLeadId || null,
    candidates: leads,
    assignmentsByLeadId,
    suppressionLookup,
    radiusMiles: safeRadius,
    maxResults: safeMax,
    intelOptions: marketRateBps ? { marketRateBps: Number(marketRateBps) } : {},
  });
  return {
    ok: true,
    verticalMode: 'REAL_ESTATE_ONLY',
    totalScanned: leads.length,
    ...radar,
  };
}

async function scanEquityAndRefiOpportunities({ repo, caller, data = {} }) {
  await assertActiveSeat({ repo, caller });
  const marketRateBps = Number(data?.marketRateBps ?? DEFAULT_MARKET_RATE_BPS) || DEFAULT_MARKET_RATE_BPS;
  const minRefiSpreadBps = Number(data?.minRefiSpreadBps ?? 50);
  const minEquityPct = Number(data?.minEquityPct ?? 35);
  const minMoveUpTenureYears = Number(data?.minMoveUpTenureYears ?? 5);
  const safeLimit = Math.max(1, Math.min(500, Number(data?.limit) || 200));

  const { leads, assignmentsByLeadId, suppressionLookup } = await _loadCallerRealEstateIntelScope({ repo, caller });
  const flagged = [];
  let scannedCount = 0;

  for (const d of leads) {
    if (!d) continue;
    const assign = assignmentsByLeadId.get(d.id) || null;
    if (isLeadSuppressedOrDnc(d, assign, suppressionLookup)) continue;
    scannedCount++;
    const evalRes = evaluateEquityAndRefiWindow(d, {
      marketRateBps,
      minRefiSpreadBps,
      minEquityPct,
      minMoveUpTenureYears,
    });
    if (evalRes.moveUpSellerFlag || evalRes.refiWindowOpen) {
      const addr = (d.propertyAddress && typeof d.propertyAddress === 'object')
        ? (d.propertyAddress.formatted || d.propertyAddress.street || '')
        : (d.propertyAddress || d.address || '');
      flagged.push({
        ...evalRes,
        id: d.id || null,
        fullName: d.fullName || d.name || [d.firstName, d.lastName].filter(Boolean).join(' ').trim() || 'Homeowner',
        propertyAddress: addr,
        city: (d.propertyAddress && typeof d.propertyAddress === 'object' ? d.propertyAddress.city : d.city) || '',
        state: (d.propertyAddress && typeof d.propertyAddress === 'object' ? d.propertyAddress.state : d.state) || '',
      });
    }
  }

  flagged.sort((a, b) => (b.score - a.score) || ((b.estimatedEquity || 0) - (a.estimatedEquity || 0)));
  const opportunities = flagged.slice(0, safeLimit);
  return {
    ok: true,
    marketRateBps,
    totalScanned: scannedCount,
    flaggedCount: opportunities.length,
    opportunities,
  };
}

module.exports = {
  inferVerticalMeta,
  saveCrmConfig,
  getCrmStatus,
  syncLead,
  syncLeadsBulk,
  enrichLead,
  extractDeal,
  generateAdCopy,
  getStreetView,
  exportAds,
  searchLeads,
  pushClickContractsHandoff,
  getIntegrationReadiness,
  handleClickContractsWebhook,
  createCheckoutSession,
  createBillingPortal,
  handleStripeWebhook,
  listAssignments,
  createAssignment,
  updateAssignment,
  getWorkspace,
  saveWorkspaceDoc,
  getSettings,
  saveSettings,
  listOutcomes,
  createOutcome,
  suppressContact,
  listSuppressed,
  clearSuppression,
  runRippleRadar,
  scanEquityAndRefiOpportunities,
};
