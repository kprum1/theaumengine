#!/usr/bin/env node
// =============================================================================
// Backfill FREE Hennepin County GIS Property Details onto existing `master_leads`
// Populates: lotSqFt, lotAcres, buildYear, propertyType, landValue, buildingValue,
// annualTax, taxDelinquentYear, salePrice, saleDate, saleDeedType, yearsOwned,
// homesteadStatus, ownerOccupied, subdivision, schoolDistrict, and rich `signals`.
//
// Zero API keys required — uses Hennepin County public ArcGIS LAND_PROPERTY layer.
//
// Usage:
//   node scripts/backfill_gis_property_details.js --dry-run
//   node scripts/backfill_gis_property_details.js --city WAYZATA --limit 200
//   node scripts/backfill_gis_property_details.js
// =============================================================================

'use strict';

const admin = require('firebase-admin');
const https = require('https');
const path  = require('path');
const {
  extractHennepinParcelSpecs,
  formatPropertySpecSignals,
  mergePropertySignals,
} = require('../functions/lib/property_specs');

const KEY = path.join(__dirname, 'serviceAccountKey.json');
admin.initializeApp({ credential: admin.credential.cert(require(KEY)) });
const db = admin.firestore();

const args = process.argv.slice(2);
const hasFlag = f => args.includes(f);
const getArg  = f => { const i = args.indexOf(f); return i !== -1 ? args[i + 1] : null; };

const DRY_RUN     = hasFlag('--dry-run');
const CITY_FILTER = getArg('--city') ? getArg('--city').toUpperCase() : null;
const LIMIT       = parseInt(getArg('--limit') || '20000', 10);

const HENNEPIN_CITIES = [
  'WAYZATA', 'MINNETONKA', 'PLYMOUTH', 'EDEN PRAIRIE',
  'EXCELSIOR', 'DEEPHAVEN', 'ORONO', 'LONG LAKE',
  'SHOREWOOD', 'MOUND', 'MEDINA', 'MAPLE PLAIN',
  'SPRING PARK', 'MINNETONKA BEACH', 'GREENWOOD', 'TONKA BAY',
  'EDINA', 'GOLDEN VALLEY', 'HOPKINS', 'ST LOUIS PARK',
];

const OUT_FIELDS = [
  'PID', 'MAILING_MUNIC_NM',
  'MKT_VAL_TOT', 'LAND_MV1', 'BLDG_MV1',
  'TAX_TOT', 'EARLIEST_DELQ_YR',
  'SALE_PRICE', 'SALE_DATE', 'SALE_CODE_NAME',
  'BUILD_YR', 'PARCEL_AREA',
  'HMSTD_CD1', 'PR_TYP_NM1',
  'SCHOOL_DIST_NO', 'ABBREV_ADDN_NM',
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

async function fetchHennepinParcelSpecsByCity(city, pageSize = 1000) {
  const pidMap = new Map();
  let offset = 0;
  const where = `MAILING_MUNIC_NM = '${city}' AND MKT_VAL_TOT >= 750000`;
  while (true) {
    const params = new URLSearchParams({
      where,
      outFields: OUT_FIELDS,
      returnGeometry: 'false',
      resultOffset: offset,
      resultRecordCount: pageSize,
      f: 'json',
    });
    const url = `https://gis.hennepin.us/arcgis/rest/services/HennepinData/LAND_PROPERTY/MapServer/1/query?${params.toString()}`;
    const resp = await httpGetJson(url);
    if (resp.error) throw new Error(JSON.stringify(resp.error));
    const features = resp.features || [];
    for (const feat of features) {
      const attrs = feat.attributes || {};
      const pid = String(attrs.PID || '').trim();
      if (!pid) continue;
      pidMap.set(pid, extractHennepinParcelSpecs(attrs));
    }
    if (!resp.exceededTransferLimit || features.length < pageSize) break;
    offset += pageSize;
  }
  return pidMap;
}

async function main() {
  console.log(`\nBackfill Free Hennepin GIS Property Details | mode=${DRY_RUN ? 'DRY RUN' : 'LIVE'} | city=${CITY_FILTER || 'ALL'} | limit=${LIMIT}`);
  const cities = CITY_FILTER ? [CITY_FILTER] : HENNEPIN_CITIES;
  const pidSpecs = new Map();

  for (const city of cities) {
    try {
      const m = await fetchHennepinParcelSpecsByCity(city);
      m.forEach((v, k) => pidSpecs.set(k, v));
      console.log(`  Fetched ${m.size} Hennepin parcels for ${city}`);
    } catch (e) {
      console.warn(`  Hennepin ${city} failed: ${e.message}`);
    }
  }
  console.log(`Total indexed Hennepin parcels: ${pidSpecs.size}`);

  const snap = await db.collection('master_leads').where('propertyPid', '>', '').get();
  let scanned = 0;
  let matched = 0;
  let updated = 0;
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

    // Preserve any paid property-detail fields (sqft, beds, baths, equity) already present
    const mergedSpecs = { ...specs };
    if (d.propertyDetailsSource && d.propertyDetailsSource !== 'hennepin_gis') {
      delete mergedSpecs.propertyDetailsSource;
    }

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
        console.log(`  [DRY RUN] ${doc.id} (${d.name || d.propertyAddress}) -> lotAcres=${mergedSpecs.lotAcres || '-'}, buildYear=${mergedSpecs.buildYear || '-'}, saleDate=${mergedSpecs.saleDate || '-'}, tax=$${mergedSpecs.annualTax || '-'}`);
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

  console.log(`\nDone. scanned=${scanned} matched=${matched} updated=${updated} (${DRY_RUN ? 'DRY RUN' : 'COMMITTED'})`);
}

main().catch(err => {
  console.error('Backfill failed:', err.message);
  process.exit(1);
});
