#!/usr/bin/env node
'use strict';

/**
 * Click Contacts — MN Pilot Batch Skip-Trace, Property Specs & DNC Scrubbing Script
 *
 * Targets unassigned MN real_estate `master_leads` missing direct phone/email
 * (prioritizing highest homeValue first), runs BatchData -> RealEstateAPI -> RentCast
 * waterfall via `functions/enrichment.js`, writes any DNC/litigator hits directly into
 * `suppression_registry`, and merges canonical 27 Property Specs + signals into Firestore.
 *
 * Security: NEVER prints raw API keys or functions/.env values.
 *
 * Usage:
 *   node scripts/batch_skiptrace_mn_pilot.js --dry-run --limit=1500
 *   node scripts/batch_skiptrace_mn_pilot.js --apply --limit=500 --min-value=1000000
 *   node scripts/batch_skiptrace_mn_pilot.js --apply --state=MN --limit=1500 --concurrency=3
 */

const fs = require('fs');
const path = require('path');
const admin = require(path.join(__dirname, '../functions/node_modules/firebase-admin'));
const { enrichLeadRecord, isExplicitEntityName } = require('../functions/enrichment');
const { isConfiguredSecret } = require('../functions/lib/env_config');

const COMMERCIAL_HINT_REGEX = /\b(applewood|artessa|zvago|summerhill|senior|assisted|living|care\s+center|nursing|apartments?|apts?|condo|coop|co-op|village|plaza|mall|center|centre|parkway|church|school|hospital|clinic|hotel|motel|resort|golf|country\s+club|marina|storage|warehouse|industrial|commercial|office|retail|mn\s+dot|mndot|metropolitan|housing|redevelopment|authority|railroad|railway|cemetery)\b/i;

function isLikelyCommercialOrEntity(d = {}) {
  const first = String(d.firstName || '').trim();
  const last = String(d.lastName || '').trim();
  const full = String(d.fullName || `${first} ${last}`).trim();
  if (isExplicitEntityName(first, last) || isExplicitEntityName(full, '')) return true;
  if (COMMERCIAL_HINT_REGEX.test(full)) return true;
  const pt = String(d.propertyType || '').toLowerCase();
  if (/commercial|industrial|exempt|apartment|institutional|agricultural|vacant\s+commercial/i.test(pt)) return true;
  return false;
}

function loadFunctionsEnv(envPath = path.join(__dirname, '../functions/.env')) {
  const out = { ...process.env };
  if (!fs.existsSync(envPath)) return out;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) out[key] = val;
  }
  return out;
}

function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    dryRun: true,
    state: 'MN',
    limit: 1500,
    minValue: 1000000,
    concurrency: 3,
    delayMs: 250,
    includePropertyDetails: true,
    includeCommercial: false,
  };
  for (const arg of argv) {
    if (arg === '--apply') opts.dryRun = false;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--no-property-details') opts.includePropertyDetails = false;
    else if (arg === '--include-commercial') opts.includeCommercial = true;
    else if (arg.startsWith('--state=')) opts.state = arg.slice('--state='.length).trim().toUpperCase();
    else if (arg.startsWith('--limit=')) opts.limit = Math.max(1, Number(arg.slice('--limit='.length)) || 1500);
    else if (arg.startsWith('--min-value=')) opts.minValue = Math.max(0, Number(arg.slice('--min-value='.length)) || 0);
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Math.max(1, Math.min(8, Number(arg.slice('--concurrency='.length)) || 3));
    else if (arg.startsWith('--delay-ms=')) opts.delayMs = Math.max(0, Number(arg.slice('--delay-ms='.length)) || 250);
  }
  return opts;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function detectDncFlag(result) {
  const providers = Array.isArray(result?.providers) ? result.providers : [];
  for (const p of providers) {
    if (p?.dnc === true || p?.doNotCall === true || p?.litigator === true || p?.tcpaLitigator === true) {
      return p.litigator || p.tcpaLitigator ? 'tcpa_litigator' : 'federal_dnc';
    }
  }
  if (result?.fields?.doNotCall === true || result?.fields?.dnc === true) {
    return 'federal_dnc';
  }
  return null;
}

async function main() {
  const opts = parseArgs();
  const env = loadFunctionsEnv();
  const hasBatchData = isConfiguredSecret(env.BATCHDATA_API_KEY);
  const hasRealEstateApi = isConfiguredSecret(env.REALESTATEAPI_KEY);
  const hasRentCast = isConfiguredSecret(env.RENTCAST_API_KEY);

  console.log(`\nClick Contacts — MN Pilot Batch Skip-Trace & DNC Scrub`);
  console.log(`Mode: ${opts.dryRun ? 'DRY RUN (no writes, $0 spend)' : 'LIVE APPLY'} | State: ${opts.state} | MinValue: $${opts.minValue.toLocaleString()} | Limit: ${opts.limit}`);
  console.log(`Providers configured: BatchData=${hasBatchData}, RealEstateAPI=${hasRealEstateApi}, RentCast=${hasRentCast}`);

  if (!opts.dryRun && !hasBatchData && !hasRealEstateApi) {
    console.error('\nERROR: --apply requires BATCHDATA_API_KEY or REALESTATEAPI_KEY in functions/.env (residential skip-trace).');
    process.exit(1);
  }

  const saPath = path.join(__dirname, 'serviceAccountKey.json');
  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert(require(saPath)) });
  }
  const db = admin.firestore();

  const snap = await db.collection('master_leads')
    .where('vertical', '==', 'real_estate')
    .get();

  const candidates = [];
  let skippedEntities = 0;
  for (const doc of snap.docs) {
    const d = doc.data() || {};
    if (opts.state && String(d.state || '').toUpperCase() !== opts.state) continue;
    if (Number(d.homeValue || 0) < opts.minValue) continue;
    if (d.doNotContact === true || d.suppressed === true) continue;
    const hasPhone = Boolean(d.phone && String(d.phone).trim());
    const hasEmail = Boolean(d.email && String(d.email).trim());
    if (hasPhone && hasEmail) continue;
    if (!d.propertyAddress && !d.address) continue;
    if (!opts.includeCommercial && isLikelyCommercialOrEntity(d)) {
      skippedEntities++;
      continue;
    }
    const hasSqft = Number(d.sqft || 0) > 0;
    const isHomestead = /homestead/i.test(String(d.homesteadStatus || '')) && !/non/i.test(String(d.homesteadStatus || ''));
    candidates.push({ id: doc.id, ref: doc.ref, data: d, hasPhone, hasEmail, hasSqft, isHomestead });
  }

  // Prioritize residential homeowners (GIS-verified sqft / homestead, missing phone) then highest homeValue
  candidates.sort((a, b) => {
    if (a.hasPhone !== b.hasPhone) return a.hasPhone ? 1 : -1;
    if (a.hasSqft !== b.hasSqft) return a.hasSqft ? -1 : 1;
    if (a.isHomestead !== b.isHomestead) return a.isHomestead ? -1 : 1;
    return Number(b.data.homeValue || 0) - Number(a.data.homeValue || 0);
  });

  const batchList = candidates.slice(0, opts.limit);
  const estLowUsd = (batchList.length * 0.10).toFixed(2);
  const estHighUsd = (batchList.length * 0.15).toFixed(2);

  console.log(`\nEligible ${opts.state} residential real_estate leads missing contact info: ${candidates.length.toLocaleString()} (filtered ${skippedEntities.toLocaleString()} commercial/entity parcels)`);
  console.log(`Selected batch: ${batchList.length.toLocaleString()} leads (est. skip-trace API cost: $${estLowUsd}–$${estHighUsd})`);

  if (opts.dryRun) {
    console.log('\nTop 10 priority targets (DRY RUN):');
    batchList.slice(0, 10).forEach((item, idx) => {
      const d = item.data;
      const name = d.fullName || [d.firstName, d.lastName].filter(Boolean).join(' ') || '(Owner)';
      console.log(`  ${String(idx + 1).padStart(2, ' ')}. ${name} | ${d.propertyAddress || d.address}, ${d.city || ''} | $${Number(d.homeValue || 0).toLocaleString()} | sqft=${d.sqft || '-'} | phone=${item.hasPhone ? 'yes' : 'no'}`);
    });
    console.log('\nDry run complete. Add BATCHDATA_API_KEY or REALESTATEAPI_KEY to functions/.env and re-run with --apply.');
    process.exit(0);
  }

  let processed = 0;
  let enrichedCount = 0;
  let phonesAdded = 0;
  let emailsAdded = 0;
  let sqftAdded = 0;
  let dncFlagged = 0;
  let errors = 0;

  for (let i = 0; i < batchList.length; i += opts.concurrency) {
    const slice = batchList.slice(i, i + opts.concurrency);
    await Promise.all(slice.map(async (item) => {
      try {
        const res = await enrichLeadRecord(item.data, {
          batchDataKey: hasBatchData ? env.BATCHDATA_API_KEY : '',
          realEstateApiKey: hasRealEstateApi ? env.REALESTATEAPI_KEY : '',
          rentCastKey: hasRentCast ? env.RENTCAST_API_KEY : '',
          apolloKey: '', // Residential skip-trace run: preserve B2B Apollo credits
          pdlKey: '',
          includePropertyDetails: opts.includePropertyDetails,
        });
        processed++;

        const dncReason = detectDncFlag(res);
        const now = new Date().toISOString();
        if (dncReason) {
          dncFlagged++;
          await db.collection('suppression_registry').add({
            ownerUid: 'system_batch_skiptrace',
            masterLeadId: item.id,
            phone: res?.fields?.phone ? String(res.fields.phone).replace(/\D/g, '') : null,
            email: res?.fields?.email ? String(res.fields.email).trim().toLowerCase() : null,
            reason: dncReason,
            suppressedAt: now,
          });
          await item.ref.set({
            doNotContact: true,
            suppressed: true,
            suppressionReason: dncReason,
            updatedAt: now,
          }, { merge: true });
          return;
        }

        if (res.updated && res.patch) {
          enrichedCount++;
          if (!item.hasPhone && res.patch.phone) phonesAdded++;
          if (!item.hasEmail && res.patch.email) emailsAdded++;
          if (!item.data.sqft && res.patch.sqft) sqftAdded++;
          await item.ref.set({ ...res.patch, updatedAt: now }, { merge: true });
        }
      } catch (err) {
        errors++;
        console.warn(`  [warn] ${item.id}: ${err.message}`);
      }
    }));

    if (opts.delayMs > 0 && i + opts.concurrency < batchList.length) {
      await sleep(opts.delayMs);
    }
    if ((i + slice.length) % 50 === 0 || i + slice.length >= batchList.length) {
      console.log(`  Progress: ${Math.min(batchList.length, i + slice.length)}/${batchList.length} | enriched=${enrichedCount} phones=${phonesAdded} emails=${emailsAdded} sqft=${sqftAdded} dnc=${dncFlagged} errors=${errors}`);
    }
  }

  console.log(`\nDONE. processed=${processed} enriched=${enrichedCount} phonesAdded=${phonesAdded} emailsAdded=${emailsAdded} sqftAdded=${sqftAdded} dncFlagged=${dncFlagged} errors=${errors}`);
  process.exit(0);
}

main().catch(err => {
  console.error('Batch skip-trace failed:', err.message);
  process.exit(1);
});
