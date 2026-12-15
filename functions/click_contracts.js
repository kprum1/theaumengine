'use strict';

const crypto = require('crypto');
const { assertSafeHttpsUrl, assertPublicResolvedHttpsUrl, _isMockedFetch } = require('./crm');
const { isConfiguredSecret, isConfiguredUrl } = require('./lib/env_config');

const ALLOWED_STAGES = new Set(['Sent to Click Contracts', 'Under Contract', 'Closed']);

function computeClickContractsSignature(rawBody, secret) {
  const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  const hex = crypto
    .createHmac('sha256', String(secret).trim())
    .update(raw)
    .digest('hex');
  return `sha256=${hex}`;
}

function verifyClickContractsSignature(rawBody, signatureHeader, secret) {
  if (!isConfiguredSecret(secret)) return false;
  if (!signatureHeader || typeof signatureHeader !== 'string') return false;
  const expectedHex = computeClickContractsSignature(rawBody, secret).replace(/^sha256=/i, '');

  const cleaned = signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleaned)) return false;
  return crypto.timingSafeEqual(Buffer.from(cleaned, 'hex'), Buffer.from(expectedHex, 'hex'));
}

function normalizeClickContractsWebhookPayload(body = {}) {
  const ownerUid = String(body.ownerUid || body.advisorUid || body.uid || '').trim();
  const handoffId = String(body.handoffId || body.id || '').trim();
  const prospectId = String(body.prospectId || '').trim();
  const stage = String(body.stage || '').trim();

  if (!ownerUid) throw new Error('ownerUid is required');
  if (!handoffId && !prospectId) throw new Error('handoffId or prospectId is required');
  if (!ALLOWED_STAGES.has(stage)) {
    throw new Error(`Invalid stage "${stage}". Expected one of: ${[...ALLOWED_STAGES].join(', ')}`);
  }

  const cleanStr = (v, maxLen = 200) => {
    if (typeof v !== 'string') return null;
    const s = v.trim().slice(0, maxLen);
    return s || null;
  };

  let commissionPct = null;
  if (body.commissionPct !== undefined && body.commissionPct !== null && body.commissionPct !== '') {
    const pct = Number(body.commissionPct);
    if (Number.isFinite(pct) && pct > 0 && pct <= 25) commissionPct = Math.round(pct * 100) / 100;
  }

  let numericValue = null;
  if (body.numericValue !== undefined && body.numericValue !== null && body.numericValue !== '') {
    const val = Math.round(Number(body.numericValue));
    if (Number.isFinite(val) && val > 0) numericValue = val;
  }

  let estCommission = null;
  if (body.estCommission !== undefined && body.estCommission !== null && body.estCommission !== '') {
    const comm = Math.round(Number(body.estCommission));
    if (Number.isFinite(comm) && comm >= 0) estCommission = comm;
  }

  let clickContractsUrl = null;
  const rawUrl = cleanStr(body.clickContractsUrl, 500);
  if (rawUrl && /^https:\/\//i.test(rawUrl)) clickContractsUrl = rawUrl;

  return {
    ownerUid,
    handoffId: handoffId || null,
    prospectId: prospectId || null,
    stage,
    externalDealId: cleanStr(body.externalDealId || body.envelopeId || body.contractId, 120),
    clickContractsUrl,
    commissionPct,
    numericValue,
    estCommission,
    updatedAt: cleanStr(body.updatedAt, 64) || new Date().toISOString(),
  };
}

function applyClickContractsStageUpdate(existingHandoffs = [], update) {
  const list = Array.isArray(existingHandoffs) ? existingHandoffs.map(item => ({ ...item })) : [];
  const idx = list.findIndex(h =>
    (update.handoffId && h.id === update.handoffId)
    || (update.prospectId && h.prospectId === update.prospectId)
  );
  if (idx === -1) return { matched: false, handoffs: list, updatedRecord: null };

  const cur = list[idx];
  const nextPct = update.commissionPct ?? cur.commissionPct ?? (cur.vertical === 'financial_advisor' ? 1.0 : 3.0);
  const nextVal = update.numericValue ?? cur.numericValue ?? 0;
  const nextComm = update.estCommission !== null
    ? update.estCommission
    : (nextVal > 0 ? Math.round(nextVal * (nextPct / 100)) : (cur.estCommission || 0));

  const updatedRecord = {
    ...cur,
    stage: update.stage,
    commissionPct: nextPct,
    numericValue: nextVal,
    estCommission: nextComm,
    ...(update.externalDealId ? { externalDealId: update.externalDealId } : {}),
    ...(update.clickContractsUrl ? { clickContractsUrl: update.clickContractsUrl } : {}),
    updatedAt: update.updatedAt,
    webhookSyncedAt: new Date().toISOString(),
  };
  list[idx] = updatedRecord;
  return { matched: true, handoffs: list, updatedRecord };
}

async function sendClickContractsOutboundHandoff({
  handoff = {},
  ownerUid = '',
  ownerEmail = '',
  webhookUrl = '',
  secret = '',
  fetchImpl = null,
  dnsLookup = null,
  enforcePublicDns = null,
}) {
  if (!isConfiguredUrl(webhookUrl) || !isConfiguredSecret(secret)) {
    return {
      ok: true,
      configured: false,
      delivered: false,
      reason: !isConfiguredUrl(webhookUrl)
        ? 'CLICK_CONTRACTS_OUTBOUND_WEBHOOK_URL not configured'
        : 'CLICK_CONTRACTS_WEBHOOK_SECRET not configured',
    };
  }

  const activeFetch = fetchImpl || globalThis.fetch;
  const shouldResolveDns = enforcePublicDns === true || Boolean(dnsLookup) || (enforcePublicDns !== false && !_isMockedFetch(activeFetch));
  const safeUrl = shouldResolveDns
    ? await assertPublicResolvedHttpsUrl(webhookUrl, 'Click Contracts Outbound Webhook URL', { dnsLookup })
    : assertSafeHttpsUrl(webhookUrl, 'Click Contracts Outbound Webhook URL');
  const payload = {
    schemaVersion: 'clickcontacts.handoff.v1',
    event: 'deal.handoff.created',
    sentAt: new Date().toISOString(),
    ownerUid: String(ownerUid || '').trim(),
    ownerEmail: String(ownerEmail || '').trim().toLowerCase(),
    handoff: {
      id: String(handoff.id || '').trim(),
      prospectId: String(handoff.prospectId || '').trim(),
      masterLeadId: String(handoff.masterLeadId || '').trim() || null,
      name: String(handoff.name || '').trim().slice(0, 160),
      coOwner: String(handoff.coOwner || '').trim().slice(0, 160) || null,
      email: String(handoff.email || '').trim().slice(0, 160) || null,
      phone: String(handoff.phone || '').trim().slice(0, 40) || null,
      propertyAddress: String(handoff.propertyAddress || '').trim().slice(0, 260) || null,
      parcelId: String(handoff.parcelId || '').trim().slice(0, 80) || null,
      dealSide: String(handoff.dealSide || 'Listing').trim().slice(0, 40),
      dealLeg: handoff.dealLeg ? String(handoff.dealLeg).trim().slice(0, 40) : null,
      programType: handoff.programType ? String(handoff.programType).trim().slice(0, 60) : null,
      parentDealId: handoff.parentDealId ? String(handoff.parentDealId).trim().slice(0, 120) : null,
      agreementType: handoff.agreementType ? String(handoff.agreementType).trim().slice(0, 160) : null,
      vertical: String(handoff.vertical || 'real_estate').trim().slice(0, 40),
      niche: String(handoff.niche || '').trim().slice(0, 100) || null,
      numericValue: Number(handoff.numericValue) > 0 ? Math.round(Number(handoff.numericValue)) : 0,
      arvUsd: Number(handoff.arvUsd) > 0 ? Math.round(Number(handoff.arvUsd)) : null,
      rehabEstUsd: Number(handoff.rehabEstUsd) >= 0 && handoff.rehabEstUsd !== null && handoff.rehabEstUsd !== undefined ? Math.round(Number(handoff.rehabEstUsd)) : null,
      earnestMoney: Number(handoff.earnestMoney) >= 0 && handoff.earnestMoney !== null && handoff.earnestMoney !== undefined ? Math.round(Number(handoff.earnestMoney)) : null,
      targetCloseDate: handoff.targetCloseDate ? String(handoff.targetCloseDate).trim().slice(0, 40) : null,
      commissionPct: Number(handoff.commissionPct) > 0 ? Number(handoff.commissionPct) : 3.0,
      estCommission: Number(handoff.estCommission) >= 0 ? Math.round(Number(handoff.estCommission)) : 0,
      isaUid: handoff.isaUid ? String(handoff.isaUid).trim().slice(0, 120) : null,
      agentUid: handoff.agentUid ? String(handoff.agentUid).trim().slice(0, 120) : null,
      loanOfficerUid: handoff.loanOfficerUid ? String(handoff.loanOfficerUid).trim().slice(0, 120) : null,
      coveStatus: handoff.coveStatus ? String(handoff.coveStatus).trim().slice(0, 60) : null,
      coveLoanAmountUsd: Number(handoff.coveLoanAmountUsd) > 0 ? Math.round(Number(handoff.coveLoanAmountUsd)) : null,
      stage: ALLOWED_STAGES.has(handoff.stage) ? handoff.stage : 'Sent to Click Contracts',
      summary: String(handoff.summary || handoff.clickContractsSummary || '').trim().slice(0, 1000) || null,
      attribution: handoff.attribution && typeof handoff.attribution === 'object' ? handoff.attribution : null,
    },
  };

  const bodyStr = JSON.stringify(payload);
  const signature = computeClickContractsSignature(bodyStr, secret);

  const resp = await activeFetch(safeUrl, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      'X-ClickContracts-Signature': signature,
      'X-ClickContacts-Event': payload.event,
    },
    body: bodyStr,
    signal: AbortSignal.timeout(12000),
  });

  const respJson = await resp.json().catch(() => null);
  if (!resp.ok) {
    throw new Error(`Click Contracts partner webhook HTTP ${resp.status}: ${respJson?.error || resp.statusText || 'failed'}`);
  }

  const remoteUrl = typeof respJson?.clickContractsUrl === 'string' && /^https:\/\//i.test(respJson.clickContractsUrl)
    ? respJson.clickContractsUrl
    : null;

  return {
    ok: true,
    configured: true,
    delivered: true,
    status: resp.status,
    externalDealId: respJson?.externalDealId || respJson?.contractId || respJson?.id || null,
    clickContractsUrl: remoteUrl,
  };
}

module.exports = {
  ALLOWED_STAGES,
  computeClickContractsSignature,
  verifyClickContractsSignature,
  normalizeClickContractsWebhookPayload,
  applyClickContractsStageUpdate,
  sendClickContractsOutboundHandoff,
};
