#!/usr/bin/env node
// =============================================================================
// Geocode remaining non-GIS `master_leads` missing `lat`/`lng` via Google
// Geocoding API (`GOOGLE_MAPS_API_KEY` in `functions/.env`), caching by unique
// address / city+state+zip so identical cities only consume 1 API request.
//
// Usage:
//   node scripts/geocode_non_gis_leads.js --dry-run
//   node scripts/geocode_non_gis_leads.js --limit 500
// =============================================================================

'use strict';

const admin = require('./node_modules/firebase-admin');
const fs    = require('fs');
const path  = require('path');

const KEY = path.join(__dirname, 'serviceAccountKey.json');
admin.initializeApp({ credential: admin.credential.cert(require(KEY)) });
const db = admin.firestore();

const args    = process.argv.slice(2);
const hasFlag = f => args.includes(f);
const getArg  = f => { const i = args.indexOf(f); return i !== -1 ? args[i + 1] : null; };

const DRY_RUN = hasFlag('--dry-run');
const LIMIT   = parseInt(getArg('--limit') || '5000', 10);

function _loadMapsKey() {
  if (process.env.GOOGLE_MAPS_API_KEY) return process.env.GOOGLE_MAPS_API_KEY.trim();
  const envPath = path.join(__dirname, '..', 'functions', '.env');
  if (!fs.existsSync(envPath)) return '';
  const raw = fs.readFileSync(envPath, 'utf8');
  const m = raw.match(/^GOOGLE_MAPS_API_KEY=(.+)$/m);
  return m && m[1] ? m[1].trim() : '';
}

function _buildGeocodeQuery(d) {
  const street = String(d.propertyAddress || d.address || '').trim();
  const city   = String(d.city || '').trim();
  const state  = String(d.state || '').trim();
  const zip    = String(d.zip || '').trim();
  const parts  = [street, city, [state, zip].filter(Boolean).join(' ')].filter(Boolean);
  if (!parts.length) return null;
  const isApprox = !street;
  return { query: parts.join(', '), isApprox };
}

async function _geocodeAddress(query, apiKey) {
  const qs = new URLSearchParams({ address: query, key: apiKey });
  const resp = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?${qs.toString()}`);
  const data = await resp.json().catch(() => ({}));
  if (data.status !== 'OK' || !data.results?.[0]?.geometry?.location) {
    return { ok: false, status: data.status || `HTTP_${resp.status}`, error: data.error_message || null };
  }
  const { lat, lng } = data.results[0].geometry.location;
  return {
    ok: true,
    lat: Math.round(Number(lat) * 1e6) / 1e6,
    lng: Math.round(Number(lng) * 1e6) / 1e6,
  };
}

async function main() {
  const apiKey = _loadMapsKey();
  if (!apiKey) {
    throw new Error('GOOGLE_MAPS_API_KEY not found in functions/.env');
  }

  console.log(`\nGeocode Non-GIS Master Leads | mode=${DRY_RUN ? 'DRY RUN' : 'LIVE'} | limit=${LIMIT}`);
  const snap = await db.collection('master_leads')
    .select('propertyAddress', 'address', 'city', 'state', 'zip', 'lat', 'lng')
    .get();

  const targets = [];
  const uniqueQueries = new Map();

  for (const doc of snap.docs) {
    if (targets.length >= LIMIT) break;
    const d = doc.data() || {};
    if (typeof d.lat === 'number' && typeof d.lng === 'number') continue;
    const q = _buildGeocodeQuery(d);
    if (!q) continue;
    targets.push({ ref: doc.ref, query: q.query, isApprox: q.isApprox });
    if (!uniqueQueries.has(q.query)) uniqueQueries.set(q.query, null);
  }

  console.log(`Found ${targets.length} leads missing lat/lng across ${uniqueQueries.size} unique geocode queries.`);
  if (DRY_RUN || targets.length === 0) {
    console.log('Dry run complete (0 Geocoding API calls, 0 Firestore writes).');
    return;
  }

  let okQueries = 0;
  let failedQueries = 0;
  for (const q of uniqueQueries.keys()) {
    const res = await _geocodeAddress(q, apiKey);
    if (res.ok) {
      uniqueQueries.set(q, res);
      okQueries++;
    } else {
      failedQueries++;
      if (res.status === 'REQUEST_DENIED' || res.status === 'OVER_QUERY_LIMIT') {
        throw new Error(`Geocoding halted (${res.status}): ${res.error || 'check API key'}`);
      }
    }
    await new Promise(r => setTimeout(r, 40));
  }

  const now = new Date().toISOString();
  const updates = [];
  for (const t of targets) {
    const coords = uniqueQueries.get(t.query);
    if (!coords) continue;
    updates.push({
      ref: t.ref,
      patch: {
        lat: coords.lat,
        lng: coords.lng,
        coordsApproximate: t.isApprox,
        updatedAt: now,
      },
    });
  }

  for (let i = 0; i < updates.length; i += 400) {
    const batch = db.batch();
    updates.slice(i, i + 400).forEach(u => batch.update(u.ref, u.patch));
    await batch.commit();
  }

  console.log(`Geocoded ${okQueries} unique queries (${failedQueries} no-match); updated ${updates.length} master_leads.`);
}

main().catch(err => { console.error(err.message || err); process.exit(1); });
