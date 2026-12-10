#!/usr/bin/env node
// =============================================================================
// Backfill FREE Carver County GIS Property Details onto existing `master_leads`
// Populates: sqft, beds, stories, buildYear, lotAcres, lotSqFt, propertyType,
// landValue, buildingValue, annualTax, salePrice, saleDate, yearsOwned,
// homesteadStatus, ownerOccupied, subdivision, schoolDistrict, and rich `signals`.
//
// Zero API keys required — uses Carver County public ArcGIS Layer 33:
//   https://gis.co.carver.mn.us/arcgis_ea/rest/services/Specialty/CC_Public_Parcel_App_Test/MapServer/33
//
// Usage:
//   node scripts/backfill_carver_gis_property_details.js --dry-run
//   node scripts/backfill_carver_gis_property_details.js --limit 200
//   node scripts/backfill_carver_gis_property_details.js
// =============================================================================

'use strict';

const admin = require('firebase-admin');
const https = require('https');
const path  = require('path');
const {
  extractCarverParcelSpecs,
  formatPropertySpecSignals,
  mergePropertySignals,
} = require('../functions/lib/property_specs');

const KEY = path.join(__dirname, 'serviceAccountKey.json');
admin.initializeApp({ credential: admin.credential.cert(require(KEY)) });
const db = admin.firestore();

const args = process.argv.slice(2);
const hasFlag = f => args.includes(f);
const getArg  = f => { const i = args.indexOf(f); return i !== -1 ? args[i + 1] : null; };

const DRY_RUN = hasFlag('--dry-run');
const LIMIT   = parseInt(getArg('--limit') || '5000', 10);

const CARVER_LAYER_URL = 'https://gis.co.carver.mn.us/arcgis_ea/rest/services/Specialty/CC_Public_Parcel_App_Test/MapServer/33/query';
const OUT_FIELDS = [
  'PID', 'CITY', 'SITEADD',
  'SQ_FT', 'BEDROOM', 'YRBLT', 'ARCH', 'Garage',
  'ACRES_POLY', 'ACRES_DEED', 'Acres_Net',
  'EMV_LAND', 'EMV_BLDG', 'EMV_TOTAL', 'TOTAL_TAX',
  'SALE_PRICE_ACT', 'SaleDate', 'SARDATE',
  'Homestead', 'USE1_DESC', 'PLAT_NAME', 'Addition', 'SCHOOL_DST',
].join(',');

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { Accept: 'application/json' } }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error(`JSON parse error: ${e.message}`)); }
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => { req.destroy(); reject(new Error('Request timeout')); });
  });
}

async function fetchCarverParcelsByPids(pids, chunkSize = 80) {
  const pidMap = new Map();
  const cleanPids = [...new Set(pids.map(p => String(p || '').replace(/[^0-9A-Za-z.-]/g, '').trim()).filter(Boolean))];

  for (let i = 0; i < cleanPids.length; i += chunkSize) {
    const chunk = cleanPids.slice(i, i + chunkSize);
    const inList = chunk.map(p => `'${p}'`).join(',');
    const params = new URLSearchParams({
      where: `PID IN (${inList})`,
      outFields: OUT_FIELDS,
      returnGeometry: 'false',
      f: 'json',
    });
    const url = `${CARVER_LAYER_URL}?${params.toString()}`;
    const resp = await httpGetJson(url);
    if (resp.error) throw new Error(JSON.stringify(resp.error));
    for (const feat of (resp.features || [])) {
      const attrs = feat.attributes || {};
      const pid = String(attrs.PID || '').trim();
      if (!pid) continue;
      pidMap.set(pid, extractCarverParcelSpecs(attrs));
    }
  }
  return pidMap;
}

async function main() {
  console.log(`\nBackfill Free Carver County GIS Property Details | mode=${DRY_RUN ? 'DRY RUN' : 'LIVE'} | limit=${LIMIT}`);

  const snap = await db.collection('master_leads')
    .where('source', '==', 'CarverCounty_GIS_$1M+_Homestead')
    .get();

  console.log(`Loaded ${snap.size} Carver County master_leads from Firestore`);

  const pids = snap.docs.map(d => String(d.data()?.propertyPid || '').trim()).filter(Boolean);
  const pidSpecs = await fetchCarverParcelsByPids(pids, 80);
  console.log(`Fetched ${pidSpecs.size} Carver County parcel records from public ArcGIS Layer 33`);

  let scanned = 0;
  let matched = 0;
  let updated = 0;
  let withSqft = 0;
  let withBeds = 0;
  let batch = db.batch();
  let batchOps = 0;
  const now = new Date().toISOString();

  for (const doc of snap.docs) {
    if (updated >= LIMIT) break;
    scanned++;
    const d = doc.data() || {};
    const pid = String(d.propertyPid || '').trim();
    const specs = pidSpecs.get(pid);
    if (!specs || !Object.keys(specs).length) continue;
    matched++;

    // Preserve any paid property-detail fields already enriched from commercial providers
    const mergedSpecs = { ...specs };
    if (d.propertyDetailsSource && d.propertyDetailsSource !== 'carver_gis') {
      delete mergedSpecs.propertyDetailsSource;
      if (d.sqft) delete mergedSpecs.sqft;
      if (d.beds) delete mergedSpecs.beds;
      if (d.baths) delete mergedSpecs.baths;
    }

    if (mergedSpecs.sqft) withSqft++;
    if (mergedSpecs.beds) withBeds++;

    const nextSignals = mergePropertySignals(
      d.signals,
      formatPropertySpecSignals({ ...d, ...mergedSpecs }, { homeValue: d.homeValue, city: d.city })
    );

    const patch = {
      ...mergedSpecs,
      signals: nextSignals,
      updatedAt: now,
    };

    if (DRY_RUN) {
      if (updated < 10) {
        console.log(`  [DRY RUN] ${doc.id} (${d.propertyAddress || d.name}) -> sqft=${mergedSpecs.sqft || '-'}, beds=${mergedSpecs.beds || '-'}, buildYear=${mergedSpecs.buildYear || '-'}, lotAcres=${mergedSpecs.lotAcres || '-'}, tax=$${mergedSpecs.annualTax || '-'}, saleDate=${mergedSpecs.saleDate || '-'}`);
      }
      updated++;
      continue;
    }

    batch.set(doc.ref, patch, { merge: true });
    batchOps++;
    updated++;
    if (batchOps >= 400) {
      await batch.commit();
      batch = db.batch();
      batchOps = 0;
    }
  }

  if (!DRY_RUN && batchOps > 0) {
    await batch.commit();
  }

  console.log(`\nDone. scanned=${scanned} matched=${matched} updated=${updated} withSqft=${withSqft} withBeds=${withBeds} (${DRY_RUN ? 'DRY RUN' : 'COMMITTED'})`);
}

main().catch(err => {
  console.error('Carver GIS backfill failed:', err.message);
  process.exit(1);
});
