#!/usr/bin/env node
'use strict';
// =====================================================================
// Click Contacts — Residential Skip-Trace Batch Agent
// Enriches residential property deeds (Carver County 1,362 + phone-less
// Hennepin County $1M+ homesteads & probate records) using BatchData
// (BATCHDATA_API_KEY) or RealEstateAPI (REALESTATEAPI_KEY).
//
// Usage:
//   node scripts/agent_residential_skiptrace.js --dry-run --county carver --limit 25
//   node scripts/agent_residential_skiptrace.js --county hennepin --limit 100
//   node scripts/agent_residential_skiptrace.js --county all --limit 250
// =====================================================================

const fs    = require('fs');
const path  = require('path');
const admin = require('firebase-admin');

const KEY = path.join(__dirname, 'serviceAccountKey.json');
admin.initializeApp({ credential: admin.credential.cert(require(KEY)) });
const db = admin.firestore();

const {
  enrichWithSkipTrace,
  hasValidMx,
  isExplicitEntityName,
} = require('../functions/enrichment');

const args    = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const getArg  = (f, d) => { const i = args.indexOf(f); return i !== -1 && args[i + 1] ? args[i + 1] : d; };
const COUNTY  = getArg('--county', 'all').toLowerCase(); // carver | hennepin | probate | all
const LIMIT   = parseInt(getArg('--limit', '50'), 10);
const DELAY   = parseInt(getArg('--delay', '350'), 10);

const sleep = ms => new Promise(r => setTimeout(r, ms));

function loadEnvSecrets() {
  const envPath = path.join(__dirname, '..', 'functions', '.env');
  const out = {
    batchDataKey:     process.env.BATCHDATA_API_KEY || '',
    realEstateApiKey: process.env.REALESTATEAPI_KEY || '',
  };
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      const val = m[2].replace(/^['"]|['"]$/g, '').trim();
      if (m[1] === 'BATCHDATA_API_KEY' && !out.batchDataKey) out.batchDataKey = val;
      if (m[1] === 'REALESTATEAPI_KEY' && !out.realEstateApiKey) out.realEstateApiKey = val;
    }
  }
  return out;
}

function matchesCountyFilter(doc) {
  const src = String(doc.source || '').toLowerCase();
  if (COUNTY === 'carver')   return src.includes('carver');
  if (COUNTY === 'hennepin') return src.includes('hennepin');
  if (COUNTY === 'probate')  return src.includes('probate') || doc.reNicheId === 're-probate';
  return src.includes('carver') || src.includes('hennepin') || src.includes('probate');
}

async function main() {
  const creds = loadEnvSecrets();
  const activeProvider = creds.batchDataKey ? 'BatchData' : (creds.realEstateApiKey ? 'RealEstateAPI' : 'NONE');
  console.log(`\n── Residential Skip-Trace Agent (${DRY_RUN ? 'DRY RUN' : 'LIVE'} | county=${COUNTY} | provider=${activeProvider}) ──`);

  if (!DRY_RUN && activeProvider === 'NONE') {
    console.error('❌ Set BATCHDATA_API_KEY or REALESTATEAPI_KEY in functions/.env or environment before running live.');
    process.exit(1);
  }

  const snap = await db.collection('master_leads')
    .where('vertical', '==', 'real_estate')
    .get();

  const candidates = [];
  const counts = { scanned: snap.size, countyMatched: 0, alreadyHasPhone: 0, missingAddress: 0, junkName: 0 };

  snap.forEach(doc => {
    const d = { id: doc.id, _ref: doc.ref, ...doc.data() };
    if (!matchesCountyFilter(d)) return;
    counts.countyMatched++;

    if (d.phone && String(d.phone).trim()) {
      counts.alreadyHasPhone++;
      return;
    }
    if (!d.propertyAddress && !d.address) {
      counts.missingAddress++;
      return;
    }
    if (isExplicitEntityName(d.firstName, d.lastName)) {
      counts.junkName++;
      return;
    }
    candidates.push(d);
  });

  // Prioritize highest homeValue properties first
  candidates.sort((a, b) => Number(b.homeValue || 0) - Number(a.homeValue || 0));
  const batch = candidates.slice(0, LIMIT);

  console.log(`Scanned RE docs : ${counts.scanned}`);
  console.log(`County matched  : ${counts.countyMatched} (already has phone: ${counts.alreadyHasPhone}, missing addr: ${counts.missingAddress}, entity/trust: ${counts.junkName})`);
  console.log(`Eligible queue  : ${candidates.length} (processing up to ${batch.length})`);

  if (DRY_RUN) {
    batch.slice(0, 10).forEach((d, idx) => {
      const ownerLabel = [d.firstName, d.lastName].filter(Boolean).join(' ').trim() || '(Address-Only Owner)';
      console.log(`  [${idx + 1}] ${ownerLabel} — ${d.propertyAddress}, ${d.city} ${d.state} ${d.zip || ''} ($${Number(d.homeValue || 0).toLocaleString()})`);
    });
    console.log('\nDry run complete — zero documents modified.');
    process.exit(0);
  }

  let matched = 0, missed = 0, errors = 0;
  for (const lead of batch) {
    try {
      const res = await enrichWithSkipTrace(lead, creds);
      if (res.matched && (res.phone || res.email)) {
        let verifiedEmail = res.email || '';
        if (verifiedEmail && !(await hasValidMx(verifiedEmail))) {
          verifiedEmail = '';
        }
        if (!res.phone && !verifiedEmail) {
          missed++;
          await sleep(DELAY);
          continue;
        }
        const now = new Date().toISOString();
        const sources = [...new Set([...(lead.enrichmentSources || []), res.provider])];
        await lead._ref.update({
          ...(!lead.firstName && res.firstName ? { firstName: res.firstName } : {}),
          ...(!lead.lastName && res.lastName ? { lastName: res.lastName } : {}),
          ...(res.phone ? { phone: res.phone } : {}),
          ...(verifiedEmail && !lead.email ? { email: verifiedEmail } : {}),
          enrichmentStatus: 'enriched',
          enrichedAt: now,
          enrichmentSources: sources,
          'enrichment.personalPhone': res.phone || lead.enrichment?.personalPhone || null,
          'enrichment.personalEmail': (verifiedEmail || lead.email) || null,
          'enrichment.contactConfidence': (res.phone && (verifiedEmail || lead.email)) ? 'high' : 'medium',
          'enrichment.enrichedAt': now,
          'enrichment.enrichmentSources': sources,
          updatedAt: now,
        });
        matched++;
        console.log(`  ✅ ${lead.firstName} ${lead.lastName} → ${res.phone || ''} ${verifiedEmail || ''}`);
      } else {
        missed++;
      }
    } catch (err) {
      errors++;
      console.warn(`  ⚠️  ${lead.id}: ${err.message}`);
    }
    await sleep(DELAY);
  }

  console.log(`\nSummary: matched=${matched}, missed=${missed}, errors=${errors}`);
  process.exit(0);
}

main().catch(err => {
  console.error('❌ Residential skip-trace error:', err.message);
  process.exit(1);
});
