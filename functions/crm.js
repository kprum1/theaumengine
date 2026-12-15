'use strict';

const net = require('net');
const dns = require('dns').promises;

const NATIVE_FETCH = typeof globalThis.fetch === 'function' ? globalThis.fetch : null;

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

function _parseIpv4ToInt(ip) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    num = ((num << 8) | n) >>> 0;
  }
  return num;
}

function _isBlockedIpv4(ip) {
  const num = _parseIpv4ToInt(ip);
  if (num === null) return true;
  const inCidr = (baseStr, maskBits) => {
    const base = _parseIpv4ToInt(baseStr);
    const mask = maskBits === 0 ? 0 : ((0xFFFFFFFF << (32 - maskBits)) >>> 0);
    return (num & mask) === (base & mask);
  };
  return (
    inCidr('0.0.0.0', 8) ||        // Current network (0.0.0.0/8)
    inCidr('10.0.0.0', 8) ||       // RFC1918 private
    inCidr('100.64.0.0', 10) ||    // CGNAT / shared address space
    inCidr('127.0.0.0', 8) ||      // Loopback
    inCidr('169.254.0.0', 16) ||   // Link-local / Cloud IMDS
    inCidr('172.16.0.0', 12) ||    // RFC1918 private
    inCidr('192.0.0.0', 24) ||     // IETF protocol assignments
    inCidr('192.0.2.0', 24) ||     // TEST-NET-1
    inCidr('192.88.99.0', 24) ||   // 6to4 relay anycast
    inCidr('192.168.0.0', 16) ||   // RFC1918 private
    inCidr('198.18.0.0', 15) ||    // Benchmarking
    inCidr('198.51.100.0', 24) ||  // TEST-NET-2
    inCidr('203.0.113.0', 24) ||   // TEST-NET-3
    inCidr('224.0.0.0', 4)         // Multicast & reserved (>= 224.0.0.0)
  );
}

function _expandIpv6Hextets(rawIp) {
  const clean = String(rawIp || '').split('%')[0].toLowerCase();
  let working = clean;
  const lastColon = clean.lastIndexOf(':');
  if (lastColon >= 0 && clean.slice(lastColon + 1).includes('.')) {
    const v4 = _parseIpv4ToInt(clean.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    working = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 1) return null;
  const full = halves.length === 2
    ? [...left, ...Array(missing).fill('0'), ...right]
    : left;
  if (full.length !== 8) return null;
  const out = [];
  for (const h of full) {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
    out.push(parseInt(h, 16));
  }
  return out;
}

function _isBlockedIpv6(ip) {
  const h = _expandIpv6Hextets(ip);
  if (!h) return true;
  const allZeroPrefix = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
  // Unspecified :: or Loopback ::1
  if (allZeroPrefix && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;
  // IPv4-mapped IPv6 ::ffff:0:0/96 (blocked unconditionally to prevent dual-stack SSRF bypass)
  if (allZeroPrefix && h[5] === 0xffff) return true;
  // IPv4-compatible ::/96 -> inspect embedded IPv4
  if (allZeroPrefix && h[5] === 0) {
    const v4 = `${(h[6] >>> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >>> 8) & 0xff}.${h[7] & 0xff}`;
    return _isBlockedIpv4(v4);
  }
  // NAT64 64:ff9b::/96 -> inspect trailing 32 bits
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    const v4 = `${(h[6] >>> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >>> 8) & 0xff}.${h[7] & 0xff}`;
    return _isBlockedIpv4(v4);
  }
  // IPv6 ULA fc00::/7 (includes AWS EC2 IPv6 IMDS fd00:ec2::254)
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // Multicast ff00::/8
  if ((h[0] & 0xff00) === 0xff00) return true;
  // Teredo 2001:0000::/32 or 6to4 2002::/16
  if (h[0] === 0x2001 && h[1] === 0x0000) return true;
  if (h[0] === 0x2002) {
    const v4 = `${(h[1] >>> 8) & 0xff}.${h[1] & 0xff}.${(h[2] >>> 8) & 0xff}.${h[2] & 0xff}`;
    if (_isBlockedIpv4(v4)) return true;
  }
  return false;
}

function isBlockedIp(ip) {
  const bare = String(ip || '').replace(/^\[|\]$/g, '').split('%')[0].trim();
  const ver = net.isIP(bare);
  if (ver === 4) return _isBlockedIpv4(bare);
  if (ver === 6) return _isBlockedIpv6(bare);
  return true;
}

function _isMockedFetch(fetchFn) {
  return Boolean(NATIVE_FETCH && fetchFn && fetchFn !== NATIVE_FETCH);
}

/**
 * Reject non-HTTPS URLs, credentials in URLs, trailing-dot hostnames, localhost,
 * and private/link-local/IMDS/ULA/CGNAT/mapped-IPv6 ranges to prevent SSRF.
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
  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost || rawHost.endsWith('.')) {
    throw new Error(`${fieldName} host is not allowed.`);
  }
  const host = (rawHost.startsWith('[') && rawHost.endsWith(']')) ? rawHost.slice(1, -1) : rawHost;
  const hostBare = host.split('%')[0];
  if (
    !hostBare ||
    hostBare === 'localhost' ||
    hostBare.endsWith('.localhost') ||
    hostBare.endsWith('.local') ||
    hostBare.endsWith('.internal') ||
    hostBare.endsWith('.localdomain') ||
    /^(0x[0-9a-f]+|0\d+|\d+)$/i.test(hostBare) ||
    (net.isIP(hostBare) && isBlockedIp(hostBare))
  ) {
    throw new Error(`${fieldName} host is not allowed.`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Validate HTTPS URL syntax and resolve hostname via DNS to ensure all A/AAAA
 * records point strictly to public routable IP addresses (defeating DNS rebinding).
 */
async function assertPublicResolvedHttpsUrl(rawUrl, fieldName = 'URL', { dnsLookup = null } = {}) {
  const safe = assertSafeHttpsUrl(rawUrl, fieldName);
  const parsed = new URL(safe);
  const rawHost = parsed.hostname.toLowerCase();
  const host = (rawHost.startsWith('[') && rawHost.endsWith(']')) ? rawHost.slice(1, -1) : rawHost;
  const hostBare = host.split('%')[0];
  if (net.isIP(hostBare)) {
    if (isBlockedIp(hostBare)) {
      throw new Error(`${fieldName} host IP is not allowed.`);
    }
    return safe;
  }
  const lookupFn = dnsLookup || ((h) => dns.lookup(h, { all: true }));
  let records;
  try {
    records = await lookupFn(hostBare);
  } catch (_) {
    throw new Error(`${fieldName} hostname could not be resolved.`);
  }
  const list = Array.isArray(records) ? records : [records];
  if (!list.length || list.some(r => !r?.address || isBlockedIp(r.address))) {
    throw new Error(`${fieldName} resolves to a blocked or non-public IP address.`);
  }
  return safe;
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

async function _postJson(url, {
  headers = {},
  body,
  timeoutMs = 12000,
  fetchImpl = null,
  dnsLookup = null,
  enforcePublicDns = null,
  fieldName = 'Outbound URL',
}) {
  const activeFetch = fetchImpl || globalThis.fetch;
  const shouldResolveDns = enforcePublicDns === true || Boolean(dnsLookup) || (enforcePublicDns !== false && !_isMockedFetch(activeFetch));
  if (shouldResolveDns) {
    await assertPublicResolvedHttpsUrl(url, fieldName, { dnsLookup });
  } else {
    assertSafeHttpsUrl(url, fieldName);
  }
  const resp = await activeFetch(url, {
    method: 'POST',
    redirect: 'error',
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

async function pushToSalesforce(lead, creds, _callerEmail, opts = {}) {
  const token = cleanStr(creds?.accessToken);
  const base  = assertSafeHttpsUrl(creds?.instanceUrl || '', 'Salesforce Instance URL');
  if (!token) throw new Error('Salesforce access token is not configured.');
  const fetchImpl = typeof opts === 'function' ? opts : (opts?.fetchImpl || null);
  const dnsLookup = (opts && typeof opts === 'object') ? (opts.dnsLookup || null) : null;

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
    fetchImpl,
    dnsLookup,
    fieldName: 'Salesforce Instance URL',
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

async function pushToWebhook(lead, creds, callerEmail, opts = {}) {
  const url    = assertSafeHttpsUrl(creds?.webhookUrl || '', 'Webhook URL');
  const secret = cleanStr(creds?.webhookSecret);
  const fetchImpl = typeof opts === 'function' ? opts : (opts?.fetchImpl || null);
  const dnsLookup = (opts && typeof opts === 'object') ? (opts.dnsLookup || null) : null;

  const { resp } = await _postJson(url, {
    headers: secret ? { 'X-Webhook-Secret': secret } : {},
    body: {
      schemaVersion: SCHEMA_VERSION,
      event: 'click_contacts.lead_sync',
      exportedBy: callerEmail,
      exportedAt: new Date().toISOString(),
      lead,
    },
    fetchImpl,
    dnsLookup,
    fieldName: 'Webhook URL',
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
  isBlockedIp,
  assertSafeHttpsUrl,
  assertPublicResolvedHttpsUrl,
  _isMockedFetch,
  normalizeLeadPayload,
  sanitizeCrmDocSummary,
};
