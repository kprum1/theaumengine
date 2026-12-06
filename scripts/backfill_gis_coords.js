#!/usr/bin/env node
// =============================================================================
// Backfill `lat` / `lng` WGS84 parcel centroids on existing GIS `master_leads`
// Usage:
//   node scripts/backfill_gis_coords.js --dry-run
//   node scripts/backfill_gis_coords.js --county hennepin --limit 500
//   node scripts/backfill_gis_coords.js --county all
// =============================================================================

'use strict';

const admin = require('firebase-admin');
const https = require('https');
const path  = require('path');
const { extractArcgisLatLng } = require('./lib/gis_geo');

const KEY = path.join(__dirname, 'serviceAccountKey.json');
admin.initializeApp({ credential: admin.credential.cert(require(KEY)) });
const db = admin.firestore();

const args = process.argv.slice(2);
const hasFlag = f => args.includes(f);
const getArg  = f => { const i = args.indexOf(f); return i !== -1 ? args[i + 1] : null; };

const DRY_RUN = hasFlag('--dry-run');
const COUNTY  = (getArg('--county') || 'all').toLowerCase();
const LIMIT   = parseInt(getArg('--limit') || '20000', 10);

const HENNEPIN_CITIES = [
  'WAYZATA', 'MINNETONKA', 'PLYMOUTH', 'EDEN PRAIRIE',
  'EXCELSIOR', 'DEEPHAVEN', 'ORONO', 'LONG LAKE',
  'SHOREWOOD', 'MOUND', 'MEDINA', 'MAPLE PLAIN',
  'SPRING PARK', 'MINNETONKA BEACH', 'GREENWOOD', 'TONKA BAY',
];

const CARVER_CITIES = [
  'CHASKA', 'CHANHASSEN', 'VICTORIA', 'WACONIA',
  'WATERTOWN', 'NORWOOD YOUNG AMERICA', 'COLOGNE',
  'CARVER', 'HAMBURG', 'MAYER',
];

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'Accept': 'application/json' } }, res => {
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

async function fetchArcgisPidCoords({ host, pathName, where, pidField = 'PID', pageSize = 1000 }) {
  const pidToCoords = new Map();
  let offset = 0;
  while (true) {
    const params = new URLSearchParams({
      where,
      outFields: pidField,
      returnGeometry: 'true',
      outSR: '4326',
      resultOffset: offset,
      resultRecordCount: pageSize,
      f: 'json',
    });
    const url = `https://${host}${pathName}?${params.toString()}`;
    const resp = await httpGetJson(url);
    if (resp.error) throw new Error(JSON.stringify(resp.error));
    const features = resp.features || [];
    for (const feat of features) {
      const pid = String(feat.attributes?.[pidField] || '').trim();
      if (!pid) continue;
      const coords = extractArcgisLatLng(feat.geometry);
      if (coords) pidToCoords.set(pid, coords);
    }
    if (!resp.exceededTransferLimit || features.length < pageSize) break;
    offset += pageSize;
  }
  return pidToCoords;
}

async function main() {
  console.log(`\nBackfill GIS Coords | mode=${DRY_RUN ? 'DRY RUN' : 'LIVE'} | county=${COUNTY} | limit=${LIMIT}`);
  const pidCoords = new Map();

  if (COUNTY === 'all' || COUNTY === 'hennepin') {
    for (const city of HENNEPIN_CITIES) {
      try {
        const m = await fetchArcgisPidCoords({
          host: 'gis.hennepin.us',
          pathName: '/arcgis/rest/services/HennepinData/LAND_PROPERTY/MapServer/1/query',
          where: `MAILING_MUNIC_NM = '${city}' AND MKT_VAL_TOT >= 1000000 AND HMSTD_CD1 = 'H'`,
        });
        m.forEach((v, k) => pidCoords.set(`hennepin:${k}`, v));
      } catch (e) {
        console.warn(`  Hennepin ${city} failed: ${e.message}`);
      }
    }
  }

  if (COUNTY === 'all' || COUNTY === 'carver') {
    for (const city of CARVER_CITIES) {
      const cap = city.charAt(0).toUpperCase() + city.slice(1).toLowerCase();
      try {
        const m = await fetchArcgisPidCoords({
          host: 'gis.co.carver.mn.us',
          pathName: '/arcgis_ea/rest/services/Specialty/CC_ADMIN_Market_Val/MapServer/2/query',
          where: `Val_2026 >= 1000000 AND CityTwp LIKE '${cap}%' AND Property_Class LIKE 'Res%'`,
        });
        m.forEach((v, k) => pidCoords.set(`carver:${k}`, v));
      } catch (e) {
        console.warn(`  Carver ${city} failed: ${e.message}`);
      }
    }
  }

  console.log(`Loaded ${pidCoords.size} GIS parcel centroids.`);

  const sources = [];
  if (COUNTY === 'all' || COUNTY === 'hennepin') {
    sources.push({ source: 'HennepinCounty_GIS_$1M+_Homestead', prefix: 'hennepin' });
    sources.push({ source: 'Hennepin County Assessor GIS', prefix: 'hennepin' });
  }
  if (COUNTY === 'all' || COUNTY === 'carver') {
    sources.push({ source: 'CarverCounty_GIS_$1M+_Homestead', prefix: 'carver' });
  }

  const updates = [];
  for (const s of sources) {
    const snap = await db.collection('master_leads')
      .where('source', '==', s.source)
      .select('propertyPid', 'lat', 'lng')
      .get();
    for (const doc of snap.docs) {
      if (updates.length >= LIMIT) break;
      const d = doc.data() || {};
      if (typeof d.lat === 'number' && typeof d.lng === 'number') continue;
      const pid = String(d.propertyPid || '').trim();
      if (!pid) continue;
      const coords = pidCoords.get(`${s.prefix}:${pid}`);
      if (coords) updates.push({ ref: doc.ref, lat: coords.lat, lng: coords.lng });
    }
  }

  console.log(`Matched ${updates.length} existing master_leads needing lat/lng.`);
  if (DRY_RUN || updates.length === 0) {
    console.log('Dry run complete (no Firestore writes).');
    return;
  }

  const now = new Date().toISOString();
  for (let i = 0; i < updates.length; i += 400) {
    const batch = db.batch();
    updates.slice(i, i + 400).forEach(u => batch.update(u.ref, { lat: u.lat, lng: u.lng, updatedAt: now }));
    await batch.commit();
  }
  console.log(`Updated ${updates.length} master_leads with lat/lng.`);
}

main().catch(err => { console.error(err); process.exit(1); });
