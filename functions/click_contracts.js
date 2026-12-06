'use strict';

const crypto = require('crypto');

const ALLOWED_STAGES = new Set(['Sent to Click Contracts', 'Under Contract', 'Closed']);

function verifyClickContractsSignature(rawBody, signatureHeader, secret) {
  if (!secret || !String(secret).trim()) return false;
  if (!signatureHeader || typeof signatureHeader !== 'string') return false;
  const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  const expectedHex = crypto
    .createHmac('sha256', String(secret).trim())
    .update(raw)
    .digest('hex');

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

module.exports = {
  ALLOWED_STAGES,
  verifyClickContractsSignature,
  normalizeClickContractsWebhookPayload,
  applyClickContractsStageUpdate,
};
