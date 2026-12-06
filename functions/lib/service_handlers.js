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
} = require('../google_stack');
const {
  verifyClickContractsSignature,
  normalizeClickContractsWebhookPayload,
} = require('../click_contracts');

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

async function syncLead({ repo, caller, data }) {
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

async function enrichLead({ repo, caller, data }) {
  const { masterLeadId, force } = data || {};
  if (!masterLeadId || typeof masterLeadId !== 'string') {
    throw _serviceError('invalid-argument', 'masterLeadId is required.');
  }
  await repo.verifyCallerLeadAccess(caller.uid, caller.email, masterLeadId);

  const leadData = await repo.getMasterLead(masterLeadId);
  if (!leadData) {
    throw _serviceError('not-found', 'Contact not found.');
  }

  const isOperator = repo.isOperatorEmail(caller.email);
  if (leadData.email && leadData.phone && !(force && isOperator)) {
    return {
      ok: true,
      updated: false,
      alreadyComplete: true,
      fields: {
        email: leadData.email,
        phone: leadData.phone,
        linkedInUrl: leadData.linkedInUrl || '',
      },
      providers: [],
    };
  }

  const result = await enrichLeadRecord(leadData);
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
    })),
  };
}

async function extractDeal({ repo, env, caller, data }) {
  const { notes, prospect = {}, masterLeadId = null } = data || {};
  await repo.verifyCallerLeadAccess(caller.uid, caller.email, masterLeadId);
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

async function generateAdCopy({ env, data }) {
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
  const { lat, lng, address, masterLeadId = null, size } = data || {};
  await repo.verifyCallerLeadAccess(caller.uid, caller.email, masterLeadId);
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
  const { handoffs, customerId, conversionActionMap } = data || {};
  let rows = Array.isArray(handoffs) ? handoffs : null;
  if (!rows) {
    const ca = await repo.getClickAnalytics(caller.uid);
    rows = ca.handoffs || [];
  }
  const formatted = formatGoogleAdsDataManagerPayload({
    handoffs: rows,
    customerId: customerId || env.GOOGLE_ADS_CUSTOMER_ID || '',
    conversionActionMap: conversionActionMap || {},
  });
  return {
    ok: true,
    apiUploadConfigured: Boolean(env.GOOGLE_ADS_DEVELOPER_TOKEN && env.GOOGLE_ADS_REFRESH_TOKEN),
    ...formatted,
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
  if (!webhookSecret || !String(webhookSecret).trim()) {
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

module.exports = {
  inferVerticalMeta,
  saveCrmConfig,
  getCrmStatus,
  syncLead,
  enrichLead,
  extractDeal,
  generateAdCopy,
  getStreetView,
  exportAds,
  searchLeads,
  handleClickContractsWebhook,
};
