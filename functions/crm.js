'use strict';

const HUBSPOT_CONTACTS_URL = 'https://api.hubapi.com/crm/v3/objects/contacts';
const FUB_EVENTS_URL       = 'https://api.followupboss.com/v1/events';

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

  return {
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
    homeValue: Number(lead.homeValue || 0) || null,
    assets: cleanStr(lead.assets),
    niche: cleanStr(lead.niche),
    nicheId: cleanStr(lead.nicheId || lead.reNicheId),
    dealSide,
    coOwner: cleanStr(lead.coOwner),
    parcelId: cleanStr(lead.propertyPid || lead.parcelId),
    vertical,
    source: cleanStr(lead.source) || 'Click Contacts',
    status: cleanStr(lead.status) || 'New',
    notes: cleanStr(lead.notes),
  };
}

async function pushToHubSpot(lead, creds) {
  const token = cleanStr(creds?.accessToken);
  if (!token) throw new Error('HubSpot Private App token is not configured.');

  const summary = [
    lead.niche ? `Segment: ${lead.niche}` : '',
    lead.dealSide ? `Deal Side: ${lead.dealSide}` : '',
    lead.address ? `Property: ${lead.address}` : '',
    lead.parcelId ? `Parcel/MLS: ${lead.parcelId}` : '',
    lead.coOwner ? `Co-Owner: ${lead.coOwner}` : '',
    lead.notes ? `Notes: ${lead.notes}` : '',
  ].filter(Boolean).join(' | ');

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

  const resp = await fetch(HUBSPOT_CONTACTS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify({ properties }),
    signal: AbortSignal.timeout(12000),
  });

  const data = await resp.json().catch(() => ({}));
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

  const resp = await fetch(`${base}/services/data/v59.0/sobjects/Lead`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });

  const data = await resp.json().catch(() => ({}));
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
    message: [
      lead.niche ? `Segment: ${lead.niche}` : '',
      lead.dealSide ? `Side: ${lead.dealSide}` : '',
      lead.parcelId ? `Parcel: ${lead.parcelId}` : '',
      lead.coOwner ? `Co-Owner: ${lead.coOwner}` : '',
      lead.notes ? `Notes: ${lead.notes}` : '',
    ].filter(Boolean).join(' | ') || 'Synced from Click Contacts',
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

  const resp = await fetch(FUB_EVENTS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Basic ${auth}`,
      'X-System': 'ClickSuite',
      'X-System-Key': 'click-contacts-v1',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(12000),
  });

  const data = await resp.json().catch(() => ({}));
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

async function pushToWebhook(lead, creds, callerEmail) {
  const url    = assertSafeHttpsUrl(creds?.webhookUrl || '', 'Webhook URL');
  const secret = cleanStr(creds?.webhookSecret);

  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(secret ? { 'X-Webhook-Secret': secret } : {}),
    },
    body: JSON.stringify({
      event: 'click_contacts.lead_sync',
      exportedBy: callerEmail,
      exportedAt: new Date().toISOString(),
      lead,
    }),
    signal: AbortSignal.timeout(12000),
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
    webhook: {
      configured: Boolean(cleanStr(docData.webhook?.webhookUrl)),
      webhookUrl: cleanStr(docData.webhook?.webhookUrl),
      hasSecret: Boolean(cleanStr(docData.webhook?.webhookSecret)),
    },
    updatedAt: docData.updatedAt || null,
  };
}

module.exports = {
  CRM_DISPATCH,
  assertSafeHttpsUrl,
  normalizeLeadPayload,
  sanitizeCrmDocSummary,
};
