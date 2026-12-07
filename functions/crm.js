'use strict';

const SCHEMA_VERSION       = 'clickcontacts.lead.v1';
const HUBSPOT_CONTACTS_URL = 'https://api.hubapi.com/crm/v3/objects/contacts';
const FUB_EVENTS_URL       = 'https://api.followupboss.com/v1/events';
const GHL_UPSERT_URL       = 'https://services.leadconnectorhq.com/contacts/upsert';
const KVCORE_CONTACTS_URL  = 'https://api.kvcore.com/v2/public/contacts';
const LOFTY_LEADS_URL      = 'https://api.lofty.com/v1.0/leads';
const PIPEDRIVE_PERSONS_URL = 'https://api.pipedrive.com/v1/persons';

function cleanStr(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function maskSecret(val) {
  const s = cleanStr(val);
  if (!s) return '';
  if (s.length <= 6) return '••••••';
  return '••••••' + s.slice(-4);
}

/**
 * Reject non-HTTPS URLs, credentials in URLs, localhost, and private/link-local
 * IP ranges to prevent SSRF via user-supplied webhook or Salesforce URLs.
 */
function assertSafeHttpsUrl(rawUrl, fieldName = 'URL') {
  const raw = cleanStr(rawUrl);
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    throw new Error(`Invalid ${fieldName}.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${fieldName} must use https://`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${fieldName} cannot embed credentials.`);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === '[::1]' ||
    host === '::1'
  ) {
    throw new Error(`${fieldName} host is not allowed.`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

function _buildSummaryLine(lead) {
  return [
    lead.niche ? `Segment: ${lead.niche}` : '',
    lead.dealSide ? `Deal Side: ${lead.dealSide}` : '',
    lead.address ? `Property: ${lead.address}` : '',
    lead.parcelId ? `Parcel/MLS: ${lead.parcelId}` : '',
    lead.coOwner ? `Co-Owner: ${lead.coOwner}` : '',
    lead.notes ? `Notes: ${lead.notes}` : '',
  ].filter(Boolean).join(' | ');
}

function normalizeLeadPayload(lead = {}) {
  const firstName = cleanStr(lead.firstName) || cleanStr(lead.name).split(/\s+/)[0] || 'Contact';
  const lastName  = cleanStr(lead.lastName)  || cleanStr(lead.name).split(/\s+/).slice(1).join(' ') || 'Unknown';
  const email     = cleanStr(lead.email);
  const phone     = cleanStr(lead.phone);
  const address   = cleanStr(lead.propertyAddress || lead.address);
  const city      = cleanStr(lead.city);
  const state     = cleanStr(lead.state).toUpperCase();
  const zip       = cleanStr(lead.zip);
  const dealSide  = cleanStr(lead.dealSide) || 'Listing';
  const vertical  = cleanStr(lead.vertical) || 'real_estate';
  const company   = cleanStr(lead.company) || (vertical === 'real_estate' ? (address || 'Private Homeowner') : 'Private Client');
  const homeValue = Number(lead.homeValue || 0) || null;
  const coOwner   = cleanStr(lead.coOwner);
  const parcelId  = cleanStr(lead.propertyPid || lead.parcelId);
  const attr      = (lead.attribution && typeof lead.attribution === 'object') ? lead.attribution : {};
  const enr       = (lead.enrichment && typeof lead.enrichment === 'object') ? lead.enrichment : {};

  return {
    schemaVersion: SCHEMA_VERSION,
    id: cleanStr(lead.masterLeadId || lead.id),
    firstName,
    lastName,
    fullName: `${firstName} ${lastName}`.trim(),
    email,
    phone,
    company,
    title: cleanStr(lead.title || lead.niche),
    address,
    city,
    state,
    zip,
    homeValue,
    assets: cleanStr(lead.assets),
    niche: cleanStr(lead.niche),
    nicheId: cleanStr(lead.nicheId || lead.reNicheId),
    dealSide,
    coOwner,
    parcelId,
    vertical,
    source: cleanStr(lead.source) || 'Click Contacts',
    status: cleanStr(lead.status) || 'New',
    notes: cleanStr(lead.notes),
    property: {
      address,
      city,
      state,
      zip,
      homeValue,
      parcelId,
      dealSide,
      coOwner,
      ...(Number(lead.sqft) > 0 ? { sqft: Math.round(Number(lead.sqft)) } : {}),
      ...(Number(lead.beds) > 0 ? { beds: Number(lead.beds) } : {}),
      ...(Number(lead.baths) > 0 ? { baths: Number(lead.baths) } : {}),
      ...(Number(lead.buildYear || lead.yearBuilt) > 0 ? { buildYear: Math.round(Number(lead.buildYear || lead.yearBuilt)) } : {}),
      ...(Number(lead.lotSqFt) > 0 ? { lotSqFt: Math.round(Number(lead.lotSqFt)) } : {}),
      ...(Number(lead.lotAcres) > 0 ? { lotAcres: Number(lead.lotAcres) } : {}),
      ...(cleanStr(lead.propertyType) ? { propertyType: cleanStr(lead.propertyType) } : {}),
      ...(Number(lead.salePrice) > 0 ? { salePrice: Math.round(Number(lead.salePrice)) } : {}),
      ...(cleanStr(lead.saleDate) ? { saleDate: cleanStr(lead.saleDate) } : {}),
      ...(Number(lead.annualTax) > 0 ? { annualTax: Math.round(Number(lead.annualTax)) } : {}),
      ...(Number(lead.estimatedEquity) > 0 ? { estimatedEquity: Math.round(Number(lead.estimatedEquity)) } : {}),
      ...(Number(lead.equityPercent) > 0 ? { equityPercent: Number(lead.equityPercent) } : {}),
      ...(lead.openMortgageBalance !== undefined && lead.openMortgageBalance !== null && Number.isFinite(Number(lead.openMortgageBalance))
        ? { openMortgageBalance: Math.round(Number(lead.openMortgageBalance)) } : {}),
    },
    enrichment: {
      enrichmentStatus: cleanStr(lead.enrichmentStatus) || (email || phone ? 'enriched' : 'pending'),
      enrichmentSources: Array.isArray(lead.enrichmentSources) ? lead.enrichmentSources : (Array.isArray(enr.enrichmentSources) ? enr.enrichmentSources : []),
      linkedInUrl: cleanStr(lead.linkedInUrl || enr.linkedInUrl),
      contactConfidence: cleanStr(enr.contactConfidence),
    },
    attribution: {
      gclid: cleanStr(attr.gclid || lead.gclid),
      wbraid: cleanStr(attr.wbraid || lead.wbraid),
      gbraid: cleanStr(attr.gbraid || lead.gbraid),
      utmSource: cleanStr(attr.utm_source || attr.utmSource),
      utmMedium: cleanStr(attr.utm_medium || attr.utmMedium),
      utmCampaign: cleanStr(attr.utm_campaign || attr.utmCampaign),
    },
  };
}

async function _postJson(url, { headers = {}, body, timeoutMs = 12000 }) {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await resp.json().catch(() => ({}));
  return { resp, data };
}

async function pushToHubSpot(lead, creds) {
  const token = cleanStr(creds?.accessToken);
  if (!token) throw new Error('HubSpot Private App token is not configured.');

  const summary = _buildSummaryLine(lead);
  const properties = {
    firstname: lead.firstName,
    lastname:  lead.lastName,
    ...(lead.email ? { email: lead.email } : {}),
    ...(lead.phone ? { phone: lead.phone } : {}),
    ...(lead.company ? { company: lead.company } : {}),
    ...(lead.title ? { jobtitle: lead.title } : {}),
    ...(lead.address ? { address: lead.address } : {}),
    ...(lead.city ? { city: lead.city } : {}),
    ...(lead.state ? { state: lead.state } : {}),
    ...(lead.zip ? { zip: lead.zip } : {}),
    ...(summary ? { hs_content_membership_notes: summary } : {}),
  };

  const { resp, data } = await _postJson(HUBSPOT_CONTACTS_URL, {
    headers: { Authorization: `Bearer ${token}` },
    body: { properties },
  });

  if (resp.ok) {
    return {
      ok: true,
      provider: 'hubspot',
      remoteId: data.id || null,
      statusCode: resp.status,
      message: `Created HubSpot contact ${lead.fullName}`,
    };
  }
  if (resp.status === 409) {
    const match = String(data?.message || '').match(/Existing ID:\s*(\d+)/i);
    return {
      ok: true,
      duplicate: true,
      provider: 'hubspot',
      remoteId: match ? match[1] : null,
      statusCode: 409,
      message: `HubSpot contact already exists${match ? ' (ID ' + match[1] + ')' : ''}`,
    };
  }
  throw new Error(data?.message || `HubSpot API error (${resp.status})`);
}

async function pushToSalesforce(lead, creds) {
  const token = cleanStr(creds?.accessToken);
  const base  = assertSafeHttpsUrl(creds?.instanceUrl || '', 'Salesforce Instance URL');
  if (!token) throw new Error('Salesforce access token is not configured.');

  const desc = [
    lead.niche ? `Segment: ${lead.niche}` : '',
    lead.dealSide ? `Deal Side: ${lead.dealSide}` : '',
    lead.parcelId ? `Parcel/MLS: ${lead.parcelId}` : '',
    lead.coOwner ? `Co-Owner: ${lead.coOwner}` : '',
    lead.assets ? `Est. Value: ${lead.assets}` : '',
    lead.notes ? `Notes: ${lead.notes}` : '',
  ].filter(Boolean).join('\n');

  const body = {
    FirstName:  lead.firstName,
    LastName:   lead.lastName,
    Company:    lead.company || 'Private Owner',
    ...(lead.email ? { Email: lead.email } : {}),
    ...(lead.phone ? { Phone: lead.phone } : {}),
    ...(lead.title ? { Title: lead.title } : {}),
    ...(lead.address ? { Street: lead.address } : {}),
    ...(lead.city ? { City: lead.city } : {}),
    ...(lead.state ? { State: lead.state } : {}),
    ...(lead.zip ? { PostalCode: lead.zip } : {}),
    LeadSource: lead.source || 'Click Contacts',
    Description: desc || undefined,
  };

  const { resp, data } = await _postJson(`${base}/services/data/v59.0/sobjects/Lead`, {
    headers: { Authorization: `Bearer ${token}` },
    body,
  });

  if (!resp.ok) {
    const errMsg = Array.isArray(data) ? data[0]?.message : data?.message;
    throw new Error(errMsg || `Salesforce API error (${resp.status})`);
  }
  return {
    ok: true,
    provider: 'salesforce',
    remoteId: data?.id || null,
    statusCode: resp.status,
    message: `Created Salesforce Lead ${lead.fullName}`,
  };
}

async function pushToFollowUpBoss(lead, creds) {
  const apiKey = cleanStr(creds?.apiKey);
  if (!apiKey) throw new Error('Follow Up Boss API key is not configured.');

  const auth = Buffer.from(`${apiKey}:`).toString('base64');
  const eventType = lead.dealSide === 'Buyer' ? 'Buyer Inquiry' : 'Seller Inquiry';
  const payload = {
    source: 'Click Contacts',
    system: 'Click Suite',
    type: eventType,
    message: _buildSummaryLine(lead) || 'Synced from Click Contacts',
    person: {
      firstName: lead.firstName,
      lastName:  lead.lastName,
      ...(lead.email ? { emails: [{ value: lead.email }] } : {}),
      ...(lead.phone ? { phones: [{ value: lead.phone }] } : {}),
      ...(lead.address || lead.city ? {
        addresses: [{
          street: lead.address,
          city: lead.city,
          state: lead.state,
          code: lead.zip,
        }],
      } : {}),
      tags: ['Click Contacts', lead.dealSide, lead.nicheId].filter(Boolean),
    },
    ...(lead.address ? {
      property: {
        street: lead.address,
        city: lead.city,
        state: lead.state,
        code: lead.zip,
        ...(lead.homeValue ? { price: lead.homeValue } : {}),
      },
    } : {}),
  };

  const { resp, data } = await _postJson(FUB_EVENTS_URL, {
    headers: {
      Authorization: `Basic ${auth}`,
      'X-System': 'ClickSuite',
      'X-System-Key': 'click-contacts-v1',
    },
    body: payload,
  });

  if (!resp.ok) {
    throw new Error(data?.errorMessage || data?.message || `Follow Up Boss API error (${resp.status})`);
  }
  return {
    ok: true,
    provider: 'followupboss',
    remoteId: data?.id || data?.personId || null,
    statusCode: resp.status,
    message: `Synced ${lead.fullName} to Follow Up Boss`,
  };
}

async function pushToGoHighLevel(lead, creds) {
  const accessToken = cleanStr(creds?.accessToken);
  const locationId  = cleanStr(creds?.locationId);
  if (!accessToken || !locationId) {
    throw new Error('GoHighLevel requires both Private Integration Token and Location ID.');
  }

  const body = {
    locationId,
    firstName: lead.firstName,
    lastName:  lead.lastName,
    name:      lead.fullName,
    ...(lead.email ? { email: lead.email } : {}),
    ...(lead.phone ? { phone: lead.phone } : {}),
    ...(lead.address ? { address1: lead.address } : {}),
    ...(lead.city ? { city: lead.city } : {}),
    ...(lead.state ? { state: lead.state } : {}),
    ...(lead.zip ? { postalCode: lead.zip } : {}),
    source: lead.source || 'Click Contacts',
    tags: ['Click Contacts', lead.dealSide, lead.nicheId].filter(Boolean),
  };

  const { resp, data } = await _postJson(GHL_UPSERT_URL, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Version: '2021-07-28',
      Accept: 'application/json',
    },
    body,
  });

  if (!resp.ok) {
    throw new Error(data?.message || data?.msg || `GoHighLevel API error (${resp.status})`);
  }
  return {
    ok: true,
    provider: 'gohighlevel',
    remoteId: data?.contact?.id || data?.id || null,
    statusCode: resp.status,
    message: `Upserted ${lead.fullName} in GoHighLevel`,
  };
}

async function pushToKvCore(lead, creds) {
  const apiToken = cleanStr(creds?.apiToken);
  if (!apiToken) throw new Error('kvCORE / BoldTrail API token is not configured.');

  const body = {
    first_name: lead.firstName,
    last_name:  lead.lastName,
    ...(lead.email ? { email: lead.email } : {}),
    ...(lead.phone ? { cell_phone: lead.phone } : {}),
    source: lead.source || 'Click Contacts',
    notes:  _buildSummaryLine(lead) || 'Synced from Click Contacts',
  };

  const { resp, data } = await _postJson(KVCORE_CONTACTS_URL, {
    headers: { Authorization: `Bearer ${apiToken}` },
    body,
  });

  if (!resp.ok) {
    throw new Error(data?.message || data?.error || `kvCORE API error (${resp.status})`);
  }
  return {
    ok: true,
    provider: 'kvcore',
    remoteId: data?.id || data?.data?.id || null,
    statusCode: resp.status,
    message: `Synced ${lead.fullName} to kvCORE / BoldTrail`,
  };
}

async function pushToLofty(lead, creds) {
  const apiKey = cleanStr(creds?.apiKey);
  if (!apiKey) throw new Error('Lofty / Chime API key is not configured.');

  const authHeader = /^Bearer\s+/i.test(apiKey) ? apiKey : `token ${apiKey}`;
  const body = {
    firstName: lead.firstName,
    lastName:  lead.lastName,
    ...(lead.email ? { emails: [lead.email] } : {}),
    ...(lead.phone ? { phones: [lead.phone] } : {}),
    ...(lead.address || lead.city ? {
      addresses: [{
        street: lead.address,
        city: lead.city,
        state: lead.state,
        zip: lead.zip,
      }],
    } : {}),
    source: lead.source || 'Click Contacts',
    tags:   ['Click Contacts', lead.dealSide, lead.nicheId].filter(Boolean),
    note:   _buildSummaryLine(lead) || undefined,
  };

  const { resp, data } = await _postJson(LOFTY_LEADS_URL, {
    headers: { Authorization: authHeader },
    body,
  });

  if (!resp.ok) {
    throw new Error(data?.message || data?.error || `Lofty API error (${resp.status})`);
  }
  return {
    ok: true,
    provider: 'lofty',
    remoteId: data?.leadId || data?.id || null,
    statusCode: resp.status,
    message: `Synced ${lead.fullName} to Lofty`,
  };
}

async function pushToPipedrive(lead, creds) {
  const apiToken = cleanStr(creds?.apiToken);
  if (!apiToken) throw new Error('Pipedrive API token is not configured.');

  const body = {
    name: lead.fullName,
    ...(lead.email ? { email: [{ value: lead.email, primary: true, label: 'work' }] } : {}),
    ...(lead.phone ? { phone: [{ value: lead.phone, primary: true, label: 'mobile' }] } : {}),
  };

  const { resp, data } = await _postJson(PIPEDRIVE_PERSONS_URL, {
    headers: { 'x-api-token': apiToken },
    body,
  });

  if (!resp.ok || data?.success === false) {
    throw new Error(data?.error || data?.message || `Pipedrive API error (${resp.status})`);
  }
  return {
    ok: true,
    provider: 'pipedrive',
    remoteId: data?.data?.id || null,
    statusCode: resp.status,
    message: `Created Pipedrive contact ${lead.fullName}`,
  };
}

async function pushToWebhook(lead, creds, callerEmail) {
  const url    = assertSafeHttpsUrl(creds?.webhookUrl || '', 'Webhook URL');
  const secret = cleanStr(creds?.webhookSecret);

  const { resp } = await _postJson(url, {
    headers: secret ? { 'X-Webhook-Secret': secret } : {},
    body: {
      schemaVersion: SCHEMA_VERSION,
      event: 'click_contacts.lead_sync',
      exportedBy: callerEmail,
      exportedAt: new Date().toISOString(),
      lead,
    },
  });

  if (!resp.ok) {
    throw new Error(`Webhook returned HTTP ${resp.status}`);
  }
  return {
    ok: true,
    provider: 'webhook',
    remoteId: null,
    statusCode: resp.status,
    message: `Delivered ${lead.fullName} to custom webhook`,
  };
}

const CRM_DISPATCH = {
  hubspot:      pushToHubSpot,
  salesforce:   pushToSalesforce,
  followupboss: pushToFollowUpBoss,
  gohighlevel:  pushToGoHighLevel,
  kvcore:       pushToKvCore,
  lofty:        pushToLofty,
  pipedrive:    pushToPipedrive,
  webhook:      pushToWebhook,
};

function sanitizeCrmDocSummary(docData = {}) {
  return {
    hubspot: {
      configured: Boolean(cleanStr(docData.hubspot?.accessToken)),
      preview: maskSecret(docData.hubspot?.accessToken),
    },
    salesforce: {
      configured: Boolean(cleanStr(docData.salesforce?.accessToken) && cleanStr(docData.salesforce?.instanceUrl)),
      instanceUrl: cleanStr(docData.salesforce?.instanceUrl),
      preview: maskSecret(docData.salesforce?.accessToken),
    },
    followupboss: {
      configured: Boolean(cleanStr(docData.followupboss?.apiKey)),
      preview: maskSecret(docData.followupboss?.apiKey),
    },
    gohighlevel: {
      configured: Boolean(cleanStr(docData.gohighlevel?.accessToken) && cleanStr(docData.gohighlevel?.locationId)),
      locationId: cleanStr(docData.gohighlevel?.locationId),
      preview: maskSecret(docData.gohighlevel?.accessToken),
    },
    kvcore: {
      configured: Boolean(cleanStr(docData.kvcore?.apiToken)),
      preview: maskSecret(docData.kvcore?.apiToken),
    },
    lofty: {
      configured: Boolean(cleanStr(docData.lofty?.apiKey)),
      preview: maskSecret(docData.lofty?.apiKey),
    },
    pipedrive: {
      configured: Boolean(cleanStr(docData.pipedrive?.apiToken)),
      preview: maskSecret(docData.pipedrive?.apiToken),
    },
    webhook: {
      configured: Boolean(cleanStr(docData.webhook?.webhookUrl)),
      webhookUrl: cleanStr(docData.webhook?.webhookUrl),
      hasSecret: Boolean(cleanStr(docData.webhook?.webhookSecret)),
    },
    updatedAt: docData.updatedAt || null,
  };
}

module.exports = {
  SCHEMA_VERSION,
  CRM_DISPATCH,
  assertSafeHttpsUrl,
  normalizeLeadPayload,
  sanitizeCrmDocSummary,
};
