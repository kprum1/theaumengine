'use strict';

/**
 * Real Estate Intelligence Helpers for Click Contacts (`theaumengine` transitional backend & portable API)
 * - 0.75-Mile Haversine "Ripple Radar" neighbor matching (excluding DNC / suppressed contacts)
 * - Equity & Refi Window opportunity scanner (`MOVE_UP_EQUITY` and `REFI_WINDOW` flags)
 */

const EARTH_RADIUS_MILES = 3958.7613;
const DEFAULT_RIPPLE_RADIUS_MILES = 0.75;
const DEFAULT_ANNUAL_APPRECIATION_PCT = 4.5;
const DEFAULT_MARKET_RATE_BPS = 600; // 6.00%

function haversineMiles(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS_MILES * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function hasValidCoordPair(lat, lng) {
  if (lat === null || lat === undefined || lat === '' || lng === null || lng === undefined || lng === '') {
    return false;
  }
  const nLat = Number(lat);
  const nLng = Number(lng);
  if (!Number.isFinite(nLat) || !Number.isFinite(nLng)) return false;
  if (Math.abs(nLat) > 90 || Math.abs(nLng) > 180) return false;
  if (nLat === 0 && nLng === 0) return false;
  return true;
}

function _parseCloseYear(raw) {
  if (!raw) return null;
  if (raw instanceof Date) return raw.getUTCFullYear();
  const s = String(raw).trim();
  const m = s.match(/^(\d{4})/);
  if (m) return Number(m[1]);
  const dt = new Date(s);
  return Number.isFinite(dt.getTime()) ? dt.getUTCFullYear() : null;
}

function _resolveInterestRateBps(contact = {}) {
  const deal = (contact.dealHistory && typeof contact.dealHistory === 'object') ? contact.dealHistory : {};
  const rawBps = deal.interestRateBps ?? contact.interestRateBps ?? contact.mortgageRateBps;
  if (rawBps !== undefined && rawBps !== null && rawBps !== '') {
    const n = Number(rawBps);
    if (Number.isFinite(n) && n > 0) return n < 30 ? Math.round(n * 100) : Math.round(n);
  }
  const rawPct = deal.interestRate ?? contact.interestRate ?? contact.mortgageRate;
  if (rawPct !== undefined && rawPct !== null && rawPct !== '') {
    const n = Number(rawPct);
    if (Number.isFinite(n) && n > 0) return n < 30 ? Math.round(n * 100) : Math.round(n);
  }
  return null;
}

function buildSuppressionLookup(entries = []) {
  const ids = new Set();
  const phones = new Set();
  const emails = new Set();
  for (const e of (entries || [])) {
    if (!e) continue;
    if (e.masterLeadId) ids.add(String(e.masterLeadId).trim());
    if (e.prospectId) ids.add(String(e.prospectId).trim());
    if (e.assignmentId) ids.add(String(e.assignmentId).trim());
    if (e.phone) {
      const p = String(e.phone).replace(/\D/g, '');
      if (p) phones.add(p);
    }
    if (e.email) {
      const em = String(e.email).trim().toLowerCase();
      if (em) emails.add(em);
    }
  }
  return { ids, phones, emails };
}

function isLeadSuppressedOrDnc(lead = {}, assignment = null, suppressionLookup = null) {
  if (!lead) return true;
  if (
    lead.doNotContact === true ||
    lead.suppressed === true ||
    lead.communicationConsent?.dncFlag === true ||
    String(lead.status || '').trim().toLowerCase() === 'do not contact'
  ) {
    return true;
  }
  if (assignment) {
    if (
      assignment.doNotContact === true ||
      assignment.outcome === 'do_not_contact' ||
      String(assignment.status || '').trim().toLowerCase() === 'do not contact' ||
      String(assignment.advisorStatus || '').trim().toLowerCase() === 'do not contact'
    ) {
      return true;
    }
  }
  if (suppressionLookup) {
    if (lead.id && suppressionLookup.ids.has(String(lead.id).trim())) return true;
    if (lead.masterLeadId && suppressionLookup.ids.has(String(lead.masterLeadId).trim())) return true;
    if (assignment?.assignmentId && suppressionLookup.ids.has(String(assignment.assignmentId).trim())) return true;
    if (lead.phone) {
      const p = String(lead.phone).replace(/\D/g, '');
      if (p && suppressionLookup.phones.has(p)) return true;
    }
    if (lead.email) {
      const em = String(lead.email).trim().toLowerCase();
      if (em && suppressionLookup.emails.has(em)) return true;
    }
  }
  return false;
}

function evaluateEquityAndRefiWindow(contact = {}, options = {}) {
  const nowYear = options.nowYear || new Date().getUTCFullYear();
  const marketRateBps = Number(options.marketRateBps ?? DEFAULT_MARKET_RATE_BPS) || DEFAULT_MARKET_RATE_BPS;
  const minRefiSpreadBps = Number(options.minRefiSpreadBps ?? 50);
  const minEquityPct = Number(options.minEquityPct ?? 35);
  const minMoveUpTenureYears = Number(options.minMoveUpTenureYears ?? 5);
  const annualAppreciationPct = Number(options.annualAppreciationPct ?? DEFAULT_ANNUAL_APPRECIATION_PCT);

  const deal = (contact.dealHistory && typeof contact.dealHistory === 'object') ? contact.dealHistory : {};
  const purchasePrice = Number(deal.purchasePrice ?? contact.salePrice ?? 0) || 0;
  const closeYear = _parseCloseYear(deal.lastCloseDate ?? contact.saleDate);
  const hasExplicitYearsOwned = contact.yearsOwned !== null && contact.yearsOwned !== undefined && contact.yearsOwned !== '' && Number.isFinite(Number(contact.yearsOwned));
  const yearsOwned = hasExplicitYearsOwned
    ? Number(contact.yearsOwned)
    : (closeYear && closeYear <= nowYear ? Math.max(0, nowYear - closeYear) : null);

  let estimatedCurrentValue = Number(contact.homeValue ?? contact.avmValue ?? 0) || 0;
  if (!estimatedCurrentValue && purchasePrice > 0 && yearsOwned !== null) {
    estimatedCurrentValue = Math.round(purchasePrice * Math.pow(1 + annualAppreciationPct / 100, Math.min(yearsOwned, 25)));
  }

  let estimatedEquity = Number(contact.estimatedEquity || 0) || 0;
  let equityPercent = Number(contact.equityPercent || 0) || 0;
  if (!estimatedEquity && estimatedCurrentValue > 0 && Number.isFinite(Number(contact.openMortgageBalance)) && Number(contact.openMortgageBalance) >= 0 && contact.openMortgageBalance !== null && contact.openMortgageBalance !== '') {
    estimatedEquity = Math.max(0, Math.round(estimatedCurrentValue - Number(contact.openMortgageBalance)));
    equityPercent = Math.min(100, Math.round((estimatedEquity / estimatedCurrentValue) * 1000) / 10);
  } else if (!estimatedEquity && estimatedCurrentValue > 0 && purchasePrice > 0 && yearsOwned !== null) {
    const approxRemainingLoan = Math.max(0, purchasePrice * 0.80 * Math.max(0, 1 - yearsOwned * 0.025));
    estimatedEquity = Math.max(0, Math.round(estimatedCurrentValue - approxRemainingLoan));
    equityPercent = Math.min(100, Math.round((estimatedEquity / estimatedCurrentValue) * 1000) / 10);
  } else if (!equityPercent && estimatedEquity > 0 && estimatedCurrentValue > 0) {
    equityPercent = Math.min(100, Math.round((estimatedEquity / estimatedCurrentValue) * 1000) / 10);
  }

  const interestRateBps = _resolveInterestRateBps(contact);
  const refiSpreadBps = interestRateBps ? (interestRateBps - marketRateBps) : 0;

  const refiWindowOpen = Boolean(interestRateBps && refiSpreadBps >= minRefiSpreadBps);
  const moveUpSellerFlag = Boolean(
    (equityPercent >= minEquityPct && (yearsOwned === null || yearsOwned >= minMoveUpTenureYears)) ||
    (yearsOwned !== null && yearsOwned >= 8 && estimatedCurrentValue >= 750000)
  );

  const flags = [];
  if (moveUpSellerFlag) {
    flags.push({
      code: 'MOVE_UP_EQUITY',
      label: equityPercent ? `Move-Up Equity (${Math.round(equityPercent)}% est.)` : `Long-Tenure Seller (${yearsOwned}y)`,
      severity: equityPercent >= 50 || (yearsOwned && yearsOwned >= 10) ? 'high' : 'medium',
    });
  }
  if (refiWindowOpen) {
    flags.push({
      code: 'REFI_WINDOW',
      label: `Refi Window (${(interestRateBps / 100).toFixed(2)}% vs ${(marketRateBps / 100).toFixed(2)}% mkt)`,
      severity: refiSpreadBps >= 100 ? 'high' : 'medium',
      respaNotice: 'Co-branded lender alerts require independent RESPA Section 8 partner cost-split attribution.',
    });
  }

  return {
    contactId: contact.id || null,
    masterLeadId: contact.id || null,
    estimatedCurrentValue,
    estimatedEquity,
    equityPercent,
    yearsOwned,
    interestRateBps,
    refiSpreadBps,
    moveUpSellerFlag,
    refiWindowOpen,
    flags,
    score: (moveUpSellerFlag ? 50 : 0) + (refiWindowOpen ? 40 : 0) + Math.min(10, Math.floor((yearsOwned || 0) / 2)),
  };
}

function _formatLeadDisplayName(c = {}) {
  return c.fullName || c.name || [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Homeowner';
}

function _formatLeadAddress(c = {}) {
  if (c.propertyAddress && typeof c.propertyAddress === 'object') {
    return c.propertyAddress.formatted || c.propertyAddress.street || '';
  }
  return c.propertyAddress || c.address || '';
}

function rankRippleRadarNeighbors({
  anchorLat,
  anchorLng,
  anchorContactId = null,
  candidates = [],
  assignmentsByLeadId = null,
  suppressionLookup = null,
  radiusMiles = DEFAULT_RIPPLE_RADIUS_MILES,
  maxResults = 50,
  intelOptions = {},
}) {
  if (!hasValidCoordPair(anchorLat, anchorLng)) {
    const err = new Error('Valid anchorLat and anchorLng are required for Ripple Radar.');
    err.code = 'invalid-argument';
    throw err;
  }
  const lat0 = Number(anchorLat);
  const lng0 = Number(anchorLng);

  const hits = [];
  for (const c of (candidates || [])) {
    if (!c) continue;
    const assign = assignmentsByLeadId ? (assignmentsByLeadId.get(c.id) || null) : null;
    if (anchorContactId && (c.id === anchorContactId || c.masterLeadId === anchorContactId || assign?.assignmentId === anchorContactId)) {
      continue;
    }
    if (isLeadSuppressedOrDnc(c, assign, suppressionLookup)) continue;

    const rawLat = c.geo?.lat ?? c.lat;
    const rawLng = c.geo?.lng ?? c.lng;
    if (!hasValidCoordPair(rawLat, rawLng)) continue;

    const dist = haversineMiles(lat0, lng0, Number(rawLat), Number(rawLng));
    if (dist > radiusMiles) continue;

    const intel = evaluateEquityAndRefiWindow(c, intelOptions);
    const proximityScore = Math.round((1 - dist / Math.max(0.01, radiusMiles)) * 100);
    const rankScore = Math.round(proximityScore * 0.55 + intel.score * 0.45);
    const addr = _formatLeadAddress(c);

    hits.push({
      id: c.id || null,
      masterLeadId: c.id || null,
      fullName: _formatLeadDisplayName(c),
      address: addr,
      propertyAddress: addr,
      city: (c.propertyAddress && typeof c.propertyAddress === 'object' ? c.propertyAddress.city : c.city) || '',
      state: (c.propertyAddress && typeof c.propertyAddress === 'object' ? c.propertyAddress.state : c.state) || '',
      distanceMiles: Math.round(dist * 100) / 100,
      homeValue: intel.estimatedCurrentValue,
      estimatedEquity: intel.estimatedEquity,
      yearsOwned: intel.yearsOwned,
      equityPercent: intel.equityPercent,
      moveUpSellerFlag: intel.moveUpSellerFlag,
      refiWindowOpen: intel.refiWindowOpen,
      flags: intel.flags,
      rankScore,
      hasPhone: Boolean((Array.isArray(c.phones) && c.phones.length) || c.phone),
      hasEmail: Boolean((Array.isArray(c.emails) && c.emails.length) || c.email),
    });
  }

  hits.sort((a, b) => (b.rankScore - a.rankScore) || (a.distanceMiles - b.distanceMiles));
  return {
    anchor: { lat: lat0, lng: lng0 },
    radiusMiles,
    totalMatches: hits.length,
    matches: hits.slice(0, maxResults),
  };
}

module.exports = {
  DEFAULT_RIPPLE_RADIUS_MILES,
  DEFAULT_MARKET_RATE_BPS,
  haversineMiles,
  hasValidCoordPair,
  buildSuppressionLookup,
  isLeadSuppressedOrDnc,
  evaluateEquityAndRefiWindow,
  rankRippleRadarNeighbors,
};
