#!/usr/bin/env node
'use strict';

/**
 * Click Contacts — Clean-Room MN Real Estate Parcel Exporter (Read-Only Firestore)
 *
 * Exports strictly MN residential real estate parcels from `master_leads` into
 * clean-room JSON/NDJSON for loading into the standalone Click Contacts PostgreSQL
 * database (`seed_mn_metro_postgres.js --from-json=...`).
 *
 * Zero AUM Engine / Wealth Advisor / FinTegration fields are exported, and any
 * contact matched in `suppression_registry` is marked `dncFlag: true` with
 * smsOptIn forced false.
 *
 * Usage:
 *   node scripts/export_mn_parcels_cleanroom.js --dry-run
 *   node scripts/export_mn_parcels_cleanroom.js --apply --out=/tmp/mn_parcels_cleanroom.ndjson
 *   node scripts/export_mn_parcels_cleanroom.js --apply --require-phone --out=./mn_callable.ndjson
 */

const fs = require('fs');
const path = require('path');
const admin = require(path.join(__dirname, '../functions/node_modules/firebase-admin'));

function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    dryRun: true,
    outPath: '',
    format: 'ndjson',
    limit: 20000,
    requirePhone: false,
  };
  for (const arg of argv) {
    if (arg === '--apply') opts.dryRun = false;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--require-phone') opts.requirePhone = true;
    else if (arg.startsWith('--out=')) opts.outPath = arg.slice('--out='.length).trim();
    else if (arg.startsWith('--format=')) opts.format = arg.slice('--format='.length).trim().toLowerCase() === 'json' ? 'json' : 'ndjson';
    else if (arg.startsWith('--limit=')) opts.limit = Math.max(1, Number(arg.slice('--limit='.length)) || 20000);
  }
  return opts;
}

function initFirestore() {
  if (!admin.apps.length) {
    const saPath = path.join(__dirname, 'serviceAccountKey.json');
    if (fs.existsSync(saPath)) {
      admin.initializeApp({ credential: admin.credential.cert(require(saPath)) });
    } else {
      admin.initializeApp();
    }
  }
  return admin.firestore();
}

function sanitizeParcelForClickContacts(docId, d, suppressedPhones, suppressedEmails) {
  const state = String(d.state || '').trim().toUpperCase();
  if (state !== 'MN') return null;

  const isRealEstate = d.vertical === 'real_estate'
    || (Array.isArray(d.verticals) && d.verticals.includes('real_estate'));
  if (!isRealEstate) return null;

  const homeValue = Number(d.homeValue || d.avmValue || 0) || null;
  if (!homeValue && !d.propertyAddress && !d.propertyPid) return null;

  const rawPhone = typeof d.phone === 'object' ? (d.phone?.number || d.phone?.raw_number || '') : String(d.phone || '');
  const rawEmail = typeof d.email === 'object' ? (d.email?.address || '') : String(d.email || '');
  const phoneDigits = rawPhone.replace(/\D/g, '');
  const emailLower = rawEmail.trim().toLowerCase();

  const isSuppressed = Boolean(
    d.doNotContact
    || (phoneDigits && suppressedPhones.has(phoneDigits))
    || (emailLower && suppressedEmails.has(emailLower))
  );

  const fullName = String(d.fullName || d.name || `${d.firstName || ''} ${d.lastName || ''}`.trim() || 'Homeowner').trim();

  const pidStr = String(d.propertyPid || '').toUpperCase();
  const srcStr = String(d.source || '').toLowerCase();
  const inferredCounty = d.county
    || (pidStr.startsWith('HE-') || srcStr.includes('hennepin') ? 'Hennepin' : null)
    || (pidStr.startsWith('CA-') || srcStr.includes('carver') ? 'Carver' : null)
    || (pidStr.startsWith('WA-') || srcStr.includes('washington') ? 'Washington' : null)
    || (pidStr.startsWith('RA-') || srcStr.includes('ramsey') ? 'Ramsey' : null)
    || (pidStr.startsWith('DA-') || srcStr.includes('dakota') ? 'Dakota' : null)
    || (pidStr.startsWith('SC-') || srcStr.includes('scott') ? 'Scott' : null);

  // Strictly emit clean-room Real Estate & GIS fields (zero AUM / advisor / niche fields)
  return {
    sourceLeadId: docId,
    fullName,
    coOwnerName: d.coOwnerName || d.coOwner || null,
    emails: (!isSuppressed && emailLower) ? [emailLower] : [],
    phones: (!isSuppressed && rawPhone) ? [rawPhone.trim()] : [],
    dncFlag: isSuppressed,
    smsOptIn: false,
    street: d.propertyAddress || '',
    city: d.city || '',
    state: 'MN',
    zip: String(d.zip || '').slice(0, 5),
    ...(Number.isFinite(Number(d.lat)) && Number.isFinite(Number(d.lng))
      ? { lat: Number(d.lat), lng: Number(d.lng) }
      : {}),
    propertyPid: d.propertyPid || null,
    county: inferredCounty,
    homeValue: homeValue ? Math.round(homeValue) : null,
    sqft: Number.isFinite(Number(d.sqft)) ? Number(d.sqft) : null,
    beds: Number.isFinite(Number(d.beds)) ? Number(d.beds) : null,
    baths: Number.isFinite(Number(d.baths)) ? Number(d.baths) : null,
    buildYear: Number.isFinite(Number(d.buildYear)) ? Number(d.buildYear) : null,
    lotAcres: Number.isFinite(Number(d.lotAcres)) ? Number(d.lotAcres) : null,
    lotSqFt: Number.isFinite(Number(d.lotSqFt)) ? Number(d.lotSqFt) : null,
    propertyType: d.propertyType || null,
    landValue: Number.isFinite(Number(d.landValue)) ? Number(d.landValue) : null,
    buildingValue: Number.isFinite(Number(d.buildingValue)) ? Number(d.buildingValue) : null,
    annualTax: Number.isFinite(Number(d.annualTax)) ? Number(d.annualTax) : null,
    salePrice: Number.isFinite(Number(d.salePrice)) ? Number(d.salePrice) : null,
    saleDate: d.saleDate || null,
    yearsOwned: Number.isFinite(Number(d.yearsOwned)) ? Number(d.yearsOwned) : null,
    homesteadStatus: d.homesteadStatus || null,
    ownerOccupied: typeof d.ownerOccupied === 'boolean' ? d.ownerOccupied : null,
    subdivision: d.subdivision || null,
    schoolDistrict: d.schoolDistrict || null,
    sourceSystem: 'COUNTY_ASSESSOR_GIS',
  };
}

async function main() {
  const opts = parseArgs();
  const db = initFirestore();

  const suppressedPhones = new Set();
  const suppressedEmails = new Set();
  const supSnap = await db.collection('suppression_registry').get().catch(() => ({ docs: [] }));
  for (const doc of supSnap.docs) {
    const s = doc.data() || {};
    if (s.phoneDigits) suppressedPhones.add(String(s.phoneDigits).replace(/\D/g, ''));
    if (s.emailLower) suppressedEmails.add(String(s.emailLower).trim().toLowerCase());
  }

  const leadsSnap = await db.collection('master_leads')
    .where('state', '==', 'MN')
    .limit(opts.limit)
    .get();

  const exported = [];
  const byCounty = {};
  let withPhone = 0;
  let withCoords = 0;
  let dncFlagged = 0;
  let skippedNonRe = 0;

  for (const doc of leadsSnap.docs) {
    const clean = sanitizeParcelForClickContacts(doc.id, doc.data() || {}, suppressedPhones, suppressedEmails);
    if (!clean) {
      skippedNonRe++;
      continue;
    }
    if (opts.requirePhone && clean.phones.length === 0) continue;
    exported.push(clean);
    const cty = clean.county || 'Unknown';
    byCounty[cty] = (byCounty[cty] || 0) + 1;
    if (clean.phones.length) withPhone++;
    if (Number.isFinite(clean.lat) && Number.isFinite(clean.lng)) withCoords++;
    if (clean.dncFlag) dncFlagged++;
  }

  if (opts.dryRun) {
    console.log(JSON.stringify({
      ok: true,
      mode: 'dry-run',
      scannedMnMasterLeads: leadsSnap.size,
      eligibleMnRealEstateParcels: exported.length,
      skippedNonRealEstate: skippedNonRe,
      withCallablePhone: withPhone,
      withGeoCoords: withCoords,
      dncFlagged,
      zeroAdvisorFields: true,
      byCounty,
    }, null, 2));
    return;
  }

  if (!opts.outPath) {
    throw new Error('--out=<path> is required when running with --apply');
  }

  const resolvedOut = path.resolve(opts.outPath);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  const body = opts.format === 'json'
    ? JSON.stringify(exported, null, 2) + '\n'
    : exported.map(row => JSON.stringify(row)).join('\n') + (exported.length ? '\n' : '');
  fs.writeFileSync(resolvedOut, body, 'utf8');

  console.log(JSON.stringify({
    ok: true,
    mode: 'exported',
    outPath: resolvedOut,
    format: opts.format,
    exportedCount: exported.length,
    withCallablePhone: withPhone,
    byCounty,
  }, null, 2));
}

if (require.main === module) {
  main().catch(err => {
    console.error('[export_mn_parcels_cleanroom] Fatal:', err.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, sanitizeParcelForClickContacts };
