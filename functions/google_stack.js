'use strict';

const crypto = require('crypto');
const { isConfiguredSecret } = require('./lib/env_config');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_ADS_DATA_MANAGER_INGEST_URL = 'https://datamanager.googleapis.com/v1/events:ingest';

function _sha256Normalized(value) {
  const clean = String(value || '').trim().toLowerCase();
  if (!clean) return null;
  return crypto.createHash('sha256').update(clean).digest('hex');
}

function _normalizePhoneE164(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return null;
}

function _parseJsonSafe(text) {
  const raw = String(text || '').trim();
  const stripped = raw.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim();
  return JSON.parse(stripped);
}

async function _callGeminiJson({ prompt, systemInstruction, apiKey, model = DEFAULT_GEMINI_MODEL, temperature = 0.15 }) {
  if (!apiKey || !String(apiKey).trim()) {
    throw new Error('GEMINI_API_KEY is not configured in functions/.env');
  }
  const url = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(String(apiKey).trim())}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(systemInstruction ? { systemInstruction: { parts: [{ text: systemInstruction }] } } : {}),
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature,
        responseMimeType: 'application/json',
      },
    }),
  });

  const payload = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = payload?.error?.message || `Gemini HTTP ${resp.status}`;
    throw new Error(msg);
  }
  const text = payload?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  if (!text) throw new Error('Gemini returned an empty response');
  return _parseJsonSafe(text);
}

async function extractDealFromNotesWithGemini({ notes, prospect = {}, apiKey, model = DEFAULT_GEMINI_MODEL }) {
  const cleanNotes = String(notes || '').trim().slice(0, 4000);
  if (!cleanNotes) {
    throw new Error('Call notes are required before extracting deal fields.');
  }

  const contextSummary = [
    prospect.name ? `Contact: ${prospect.name}` : null,
    prospect.propertyAddress ? `Property: ${prospect.propertyAddress}` : null,
    prospect.city ? `Location: ${[prospect.city, prospect.state].filter(Boolean).join(', ')}` : null,
    prospect.homeValue ? `Assessed/Est Value: $${Number(prospect.homeValue).toLocaleString()}` : null,
    prospect.sqft ? `Living Area: ${Number(prospect.sqft).toLocaleString()} sq ft` : null,
    (prospect.beds || prospect.baths) ? `Beds/Baths: ${[prospect.beds ? `${prospect.beds} bd` : null, prospect.baths ? `${prospect.baths} ba` : null].filter(Boolean).join(' / ')}` : null,
    (prospect.buildYear || prospect.yearBuilt) ? `Year Built: ${prospect.buildYear || prospect.yearBuilt}` : null,
    prospect.lotAcres ? `Lot Size: ${prospect.lotAcres} acres` : null,
    prospect.salePrice ? `Last Sale: $${Number(prospect.salePrice).toLocaleString()}${prospect.saleDate ? ` (${prospect.saleDate})` : ''}` : null,
    prospect.estimatedEquity ? `Est. Equity: $${Number(prospect.estimatedEquity).toLocaleString()}${prospect.equityPercent ? ` (${prospect.equityPercent}%)` : ''}` : null,
    prospect.coOwner ? `Known Co-Owner: ${prospect.coOwner}` : null,
    prospect.dealSide ? `Current Side: ${prospect.dealSide}` : null,
  ].filter(Boolean).join('\n');

  const prompt = [
    'Extract structured Click Contracts deal handoff fields from these agent/advisor call notes.',
    'Return ONLY a JSON object with keys:',
    '  dealSide: "Listing" | "Buyer" | null',
    '  commissionPct: number (between 0.5 and 15) or null',
    '  coOwner: string or null',
    '  estValueUsd: integer USD amount or null',
    '  timeline: short string (e.g. "30-60 days", "Spring 2027") or null',
    '  motivation: concise 1-sentence reason for moving/transacting or null',
    '  nextAction: concise recommended next step or null',
    '  clickContractsSummary: concise 2-sentence factual summary ready for transaction coordination',
    'Never invent facts not implied by the context or notes.',
    contextSummary ? `\nKnown Context:\n${contextSummary}` : '',
    `\nCall Notes:\n${cleanNotes}`,
  ].join('\n');

  const parsed = await _callGeminiJson({
    prompt,
    systemInstruction: 'You are a precise real estate & wealth transaction-coordination extractor. Output strict JSON only.',
    apiKey,
    model,
    temperature: 0.1,
  });

  const rawSide = String(parsed.dealSide || '').trim().toLowerCase();
  const dealSide = rawSide === 'listing' ? 'Listing' : (rawSide === 'buyer' ? 'Buyer' : null);

  let commissionPct = null;
  if (parsed.commissionPct !== null && parsed.commissionPct !== undefined && parsed.commissionPct !== '') {
    const pct = Number(parsed.commissionPct);
    if (Number.isFinite(pct) && pct >= 0.5 && pct <= 15) {
      commissionPct = Math.round(pct * 100) / 100;
    }
  }

  let estValueUsd = null;
  if (parsed.estValueUsd !== null && parsed.estValueUsd !== undefined && parsed.estValueUsd !== '') {
    const val = Math.round(Number(String(parsed.estValueUsd).replace(/[^0-9.]/g, '')));
    if (Number.isFinite(val) && val > 0) estValueUsd = val;
  }

  const cleanStr = (v, maxLen = 240) => {
    if (typeof v !== 'string') return null;
    const s = v.trim().slice(0, maxLen);
    return s || null;
  };

  return {
    dealSide,
    commissionPct,
    coOwner: cleanStr(parsed.coOwner, 120),
    estValueUsd,
    timeline: cleanStr(parsed.timeline, 120),
    motivation: cleanStr(parsed.motivation, 280),
    nextAction: cleanStr(parsed.nextAction, 200),
    clickContractsSummary: cleanStr(parsed.clickContractsSummary, 500) || cleanNotes.slice(0, 300),
    model,
  };
}

async function generateLocalAdCopyWithGemini({
  targetCity,
  targetState = 'MN',
  nicheName = 'High-Equity $1M+ Homeowners',
  avgDealValue = '$1.5M+',
  conversionNote = '',
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
}) {
  const city = String(targetCity || 'Wayzata').trim().slice(0, 80);
  const state = String(targetState || 'MN').trim().slice(0, 16);
  const niche = String(nicheName || 'High-Equity Homeowners').trim().slice(0, 100);

  const prompt = [
    `Create compliant Google Ads Responsive Search Ad (RSA) assets for a real estate team targeting ${niche} in ${city}, ${state} (avg property value ${avgDealValue}).`,
    conversionNote ? `Performance context: ${String(conversionNote).slice(0, 300)}` : '',
    'Requirements:',
    '- headlines: array of 6 short headlines, EVERY headline MUST be <= 30 characters.',
    '- descriptions: array of 4 descriptions, EVERY description MUST be <= 90 characters.',
    '- keywords: array of 8 high-intent local Google Search keywords (phrase/exact match style text, no brackets).',
    '- callouts: array of 4 concise callout phrases, each <= 25 characters.',
    '- Avoid guarantees, Fair Housing violations, or ALL CAPS.',
    'Return ONLY JSON with keys: headlines, descriptions, keywords, callouts.',
  ].filter(Boolean).join('\n');

  const parsed = await _callGeminiJson({
    prompt,
    systemInstruction: 'You are a Google Ads real estate performance copywriter. Enforce strict character limits and Fair Housing compliance.',
    apiKey,
    model,
    temperature: 0.35,
  });

  const trimList = (arr, maxItems, maxLen) => (Array.isArray(arr) ? arr : [])
    .map(s => String(s || '').trim())
    .filter(Boolean)
    .map(s => (s.length > maxLen ? s.slice(0, maxLen).trim() : s))
    .slice(0, maxItems);

  return {
    targetGeo: `${city}, ${state}`.trim(),
    niche,
    headlines: trimList(parsed.headlines, 8, 30),
    descriptions: trimList(parsed.descriptions, 4, 90),
    keywords: trimList(parsed.keywords, 10, 80),
    callouts: trimList(parsed.callouts, 4, 25),
    model,
  };
}

function buildStreetViewParams({ lat, lng, address, size = '640x320', radius = 150 }) {
  const hasCoords = Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) && (Number(lat) !== 0 || Number(lng) !== 0);
  const coordLocation = hasCoords ? `${Number(lat)},${Number(lng)}` : '';
  const addrLocation = String(address || '').trim();
  const candidates = [coordLocation, addrLocation].filter((v, idx, arr) => Boolean(v) && arr.indexOf(v) === idx);
  if (!candidates.length) return null;
  const safeSize = /^\d{2,4}x\d{2,4}$/.test(String(size)) ? String(size) : '640x320';
  const safeRadius = String(Math.max(50, Math.min(500, Number(radius) || 150)));
  return { location: candidates[0], candidates, size: safeSize, radius: safeRadius };
}

async function fetchStreetViewPreview({ lat, lng, address, apiKey, size = '640x320', radius = 150 }) {
  if (!apiKey || !String(apiKey).trim()) {
    return { ok: true, configured: false, available: false, reason: 'missing_maps_key' };
  }
  const params = buildStreetViewParams({ lat, lng, address, size, radius });
  if (!params) {
    return { ok: true, configured: true, available: false, reason: 'missing_location' };
  }

  const key = String(apiKey).trim();
  let matchedLoc = null;
  let matchedMeta = null;
  let lastMetaResp = null;
  let lastMeta = {};

  for (const candidateLoc of params.candidates) {
    const metaQs = new URLSearchParams({ location: candidateLoc, radius: params.radius, source: 'outdoor', key });
    const metaResp = await fetch(`https://maps.googleapis.com/maps/api/streetview/metadata?${metaQs.toString()}`);
    const meta = await metaResp.json().catch(() => ({}));
    lastMetaResp = metaResp;
    lastMeta = meta;
    if (metaResp.ok && meta.status === 'OK') {
      matchedLoc = candidateLoc;
      matchedMeta = meta;
      break;
    }
    if (meta.status && meta.status !== 'ZERO_RESULTS' && meta.status !== 'NOT_FOUND') {
      break;
    }
  }

  if (!matchedMeta) {
    const isCoverageGap = lastMeta.status === 'ZERO_RESULTS' || lastMeta.status === 'NOT_FOUND';
    return {
      ok: true,
      configured: true,
      available: false,
      status: lastMeta.status || `HTTP_${lastMetaResp?.status || 500}`,
      reason: isCoverageGap ? 'no_street_view_coverage' : 'maps_api_denied_or_unenabled',
      errorMessage: lastMeta.error_message || null,
    };
  }

  const imgQs = new URLSearchParams({
    size: params.size,
    location: matchedLoc,
    radius: params.radius,
    source: 'outdoor',
    return_error_code: 'true',
    key,
  });
  const imgResp = await fetch(`https://maps.googleapis.com/maps/api/streetview?${imgQs.toString()}`);
  if (!imgResp.ok) {
    return {
      ok: true,
      configured: true,
      available: false,
      status: `HTTP_${imgResp.status}`,
      reason: 'street_view_fetch_failed',
    };
  }
  const buf = Buffer.from(await imgResp.arrayBuffer());
  const contentType = imgResp.headers.get('content-type') || 'image/jpeg';
  return {
    ok: true,
    configured: true,
    available: true,
    panoId: matchedMeta.pano_id || null,
    date: matchedMeta.date || null,
    location: matchedMeta.location || null,
    imageDataUrl: `data:${contentType};base64,${buf.toString('base64')}`,
  };
}

function _formatAdsTimestamp(isoString) {
  const d = isoString ? new Date(isoString) : new Date();
  if (Number.isNaN(d.getTime())) return new Date().toISOString().replace('T', ' ').slice(0, 19) + '+00:00';
  return d.toISOString().replace('T', ' ').slice(0, 19) + '+00:00';
}

function formatGoogleAdsDataManagerPayload({ handoffs = [], customerId = '', conversionActionMap = {} }) {
  const stageActionDefaults = {
    'Sent to Click Contracts': conversionActionMap['Sent to Click Contracts'] || 'Click Contacts Handoff',
    'Under Contract': conversionActionMap['Under Contract'] || 'Click Contracts Under Contract',
    'Closed': conversionActionMap['Closed'] || 'Click Contracts Closed GCI',
  };

  const events = [];
  const csvRows = [
    'Parameters:TimeZone=+0000',
    'Google Click ID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency,Hashed Email,Hashed Phone Number',
  ];

  const csvCell = v => `"${String(v ?? '').replace(/"/g, '""')}"`;

  for (const h of handoffs) {
    if (!h) continue;
    const stage = h.stage || 'Sent to Click Contracts';
    const conversionName = stageActionDefaults[stage] || 'Click Contacts Handoff';
    const ts = _formatAdsTimestamp(h.updatedAt || h.sentAt);
    const valueUsd = Number(h.estCommission) > 0
      ? Number(h.estCommission)
      : (Number(h.numericValue) > 0 ? Math.round(Number(h.numericValue) * 0.03) : 0);

    const attr = h.attribution || {};
    const gclid = String(attr.gclid || h.gclid || '').trim();
    const wbraid = String(attr.wbraid || h.wbraid || '').trim();
    const gbraid = String(attr.gbraid || h.gbraid || '').trim();

    const emailHash = _sha256Normalized(h.email);
    const phoneE164 = _normalizePhoneE164(h.phone);
    const phoneHash = phoneE164 ? _sha256Normalized(phoneE164) : null;

    const nameParts = String(h.name || '').trim().split(/\s+/).filter(Boolean);
    const firstHash = nameParts[0] ? _sha256Normalized(nameParts[0]) : null;
    const lastHash = nameParts.length > 1 ? _sha256Normalized(nameParts.slice(1).join(' ')) : null;

    if (!gclid && !wbraid && !gbraid && !emailHash && !phoneHash) continue;

    const userIdentifiers = [];
    if (emailHash) userIdentifiers.push({ emailAddress: emailHash });
    if (phoneHash) userIdentifiers.push({ phoneNumber: phoneHash });
    if (firstHash || lastHash) {
      userIdentifiers.push({
        address: {
          ...(firstHash ? { givenName: firstHash } : {}),
          ...(lastHash ? { familyName: lastHash } : {}),
        },
      });
    }

    events.push({
      destination: customerId ? { operatingAccount: { accountType: 'GOOGLE_ADS', accountId: String(customerId).replace(/\D/g, '') }, productDestinationId: conversionName } : { conversionAction: conversionName },
      transactionId: String(h.id || ''),
      eventTimestamp: new Date(h.updatedAt || h.sentAt || Date.now()).toISOString(),
      conversionValue: valueUsd,
      currency: 'USD',
      ...(gclid || wbraid || gbraid ? {
        adIdentifiers: {
          ...(gclid ? { gclid } : {}),
          ...(wbraid ? { wbraid } : {}),
          ...(gbraid ? { gbraid } : {}),
        },
      } : {}),
      ...(userIdentifiers.length ? { userData: { userIdentifiers } } : {}),
    });

    csvRows.push([
      csvCell(gclid || wbraid || gbraid),
      csvCell(conversionName),
      csvCell(ts),
      csvCell(valueUsd),
      csvCell('USD'),
      csvCell(emailHash || ''),
      csvCell(phoneHash || ''),
    ].join(','));
  }

  return {
    eventCount: events.length,
    withClickIdCount: events.filter(e => Boolean(e.adIdentifiers)).length,
    events,
    csv: csvRows.join('\n'),
  };
}

async function exchangeGoogleAdsAccessToken({ clientId, clientSecret, refreshToken, fetchImpl = fetch }) {
  const params = new URLSearchParams({
    client_id: String(clientId).trim(),
    client_secret: String(clientSecret).trim(),
    refresh_token: String(refreshToken).trim(),
    grant_type: 'refresh_token',
  });
  const resp = await fetchImpl(GOOGLE_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
    signal: AbortSignal.timeout(12000),
  });
  const payload = await resp.json().catch(() => ({}));
  if (!resp.ok || !payload.access_token) {
    throw new Error(payload.error_description || payload.error || `Google OAuth token exchange HTTP ${resp.status}`);
  }
  return payload.access_token;
}

async function uploadGoogleAdsConversions({
  handoffs = [],
  customerId = '',
  loginCustomerId = '',
  developerToken = '',
  clientId = '',
  clientSecret = '',
  refreshToken = '',
  conversionActionMap = {},
  validateOnly = false,
  fetchImpl = fetch,
}) {
  const cleanCustomerId = String(customerId || '').replace(/\D/g, '');
  const missingKeys = [];
  if (!isConfiguredSecret(developerToken)) missingKeys.push('GOOGLE_ADS_DEVELOPER_TOKEN');
  if (!isConfiguredSecret(clientId)) missingKeys.push('GOOGLE_ADS_CLIENT_ID');
  if (!isConfiguredSecret(clientSecret)) missingKeys.push('GOOGLE_ADS_CLIENT_SECRET');
  if (!isConfiguredSecret(refreshToken)) missingKeys.push('GOOGLE_ADS_REFRESH_TOKEN');
  if (!cleanCustomerId) missingKeys.push('GOOGLE_ADS_CUSTOMER_ID');

  const formatted = formatGoogleAdsDataManagerPayload({
    handoffs,
    customerId: cleanCustomerId,
    conversionActionMap,
  });

  if (missingKeys.length > 0) {
    return {
      ok: true,
      configured: false,
      uploaded: false,
      missingKeys,
      ...formatted,
    };
  }

  if (!formatted.events.length) {
    return {
      ok: true,
      configured: true,
      uploaded: false,
      uploadedCount: 0,
      reason: 'no_attributable_events',
      ...formatted,
    };
  }

  const accessToken = await exchangeGoogleAdsAccessToken({
    clientId,
    clientSecret,
    refreshToken,
    fetchImpl,
  });

  const cleanLoginId = String(loginCustomerId || '').replace(/\D/g, '');
  const BATCH_LIMIT = 2000;
  let uploadedCount = 0;
  const batchResponses = [];

  for (let i = 0; i < formatted.events.length; i += BATCH_LIMIT) {
    const chunk = formatted.events.slice(i, i + BATCH_LIMIT);
    const destMap = new Map();
    const apiEvents = [];
    for (const ev of chunk) {
      const actionKey = ev.destination?.productDestinationId || ev.destination?.conversionAction || 'Click Contacts Handoff';
      if (!destMap.has(actionKey)) {
        destMap.set(actionKey, {
          reference: `dest_${destMap.size + 1}`,
          operatingAccount: { accountType: 'GOOGLE_ADS', accountId: cleanCustomerId },
          ...(cleanLoginId ? { loginAccount: { accountType: 'GOOGLE_ADS', accountId: cleanLoginId } } : {}),
          productDestinationId: actionKey,
        });
      }
      const destRef = destMap.get(actionKey).reference;
      apiEvents.push({
        destinationReferences: [destRef],
        transactionId: ev.transactionId,
        eventTimestamp: ev.eventTimestamp,
        conversionValue: ev.conversionValue,
        currency: ev.currency,
        ...(ev.adIdentifiers ? { adIdentifiers: ev.adIdentifiers } : {}),
        ...(ev.userData ? { userData: ev.userData } : {}),
      });
    }

    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
      'developer-token': String(developerToken).trim(),
    };
    if (cleanLoginId) headers['login-customer-id'] = cleanLoginId;

    const resp = await fetchImpl(GOOGLE_ADS_DATA_MANAGER_INGEST_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        destinations: [...destMap.values()],
        events: apiEvents,
        encoding: 'HEX',
        validateOnly: Boolean(validateOnly),
      }),
      signal: AbortSignal.timeout(15000),
    });

    const respJson = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const msg = respJson?.error?.message || `Google Ads Data Manager API HTTP ${resp.status}`;
      throw new Error(msg);
    }
    uploadedCount += apiEvents.length;
    batchResponses.push({
      requestId: respJson.requestId || null,
      count: apiEvents.length,
    });
  }

  return {
    ok: true,
    configured: true,
    uploaded: true,
    validateOnly: Boolean(validateOnly),
    uploadedCount,
    batches: batchResponses,
    ...formatted,
  };
}

module.exports = {
  extractDealFromNotesWithGemini,
  generateLocalAdCopyWithGemini,
  buildStreetViewParams,
  fetchStreetViewPreview,
  formatGoogleAdsDataManagerPayload,
  exchangeGoogleAdsAccessToken,
  uploadGoogleAdsConversions,
  _sha256Normalized,
  _normalizePhoneE164,
};
