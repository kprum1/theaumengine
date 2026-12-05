#!/usr/bin/env node
'use strict';
// Backfill vertical: 'real_estate', verticals: ['real_estate', 'financial_advisor'],
// reNicheId, and dealSide onto all existing Real-Estate-capable records in master_leads
// WITHOUT modifying nicheId or disrupting Wave 1 Financial Advisor assignments.
//
// Usage:
//   node scripts/backfill_re_vertical.js --dry-run
//   node scripts/backfill_re_vertical.js

const admin = require('firebase-admin');
const path  = require('path');
const KEY   = path.join(__dirname, 'serviceAccountKey.json');

admin.initializeApp({ credential: admin.credential.cert(require(KEY)) });
const db = admin.firestore();

const { inferVerticalMeta } = require('../functions/enrichment');
const DRY_RUN = process.argv.includes('--dry-run');

function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

async function run() {
  console.log(`\n── RE Vertical Backfill (${DRY_RUN ? 'DRY RUN' : 'LIVE'}) ──────────────────────`);
  const snap = await db.collection('master_leads').get();
  console.log(`Scanned ${snap.size} master_leads documents.`);

  const counts = {
    totalScanned: snap.size,
    eligibleRE: 0,
    needsUpdate: 0,
    byReNiche: {},
    bySource: {},
  };

  const pendingWrites = [];
  const now = new Date().toISOString();

  snap.forEach(doc => {
    const data = doc.data();
    const meta = inferVerticalMeta(data);
    if (meta.vertical !== 'real_estate') return;

    counts.eligibleRE++;
    const rk = meta.reNicheId || 're-other';
    counts.byReNiche[rk] = (counts.byReNiche[rk] || 0) + 1;
    const sk = data.source || 'UNKNOWN';
    counts.bySource[sk] = (counts.bySource[sk] || 0) + 1;

    const patch = {};
    if (data.vertical !== meta.vertical) patch.vertical = meta.vertical;
    if (!arraysEqual(data.verticals, meta.verticals)) patch.verticals = meta.verticals;
    if (meta.reNicheId && data.reNicheId !== meta.reNicheId) patch.reNicheId = meta.reNicheId;
    if (meta.dealSide && !data.dealSide) patch.dealSide = meta.dealSide;

    const pid = data.propertyPid || data.parcelId || data.rawPayload?.PID || '';
    if (pid && !data.propertyPid) patch.propertyPid = String(pid).trim();

    if (Object.keys(patch).length > 0) {
      patch.updatedAt = now;
      counts.needsUpdate++;
      pendingWrites.push({ ref: doc.ref, patch });
    }
  });

  console.log(`RE-capable leads matched : ${counts.eligibleRE}`);
  console.log(`Documents needing update : ${counts.needsUpdate}`);
  console.log('By reNicheId             :', counts.byReNiche);
  console.log('By source                :', counts.bySource);

  if (DRY_RUN) {
    console.log('\nDry run complete — zero documents modified.');
    process.exit(0);
  }

  let committed = 0;
  for (let i = 0; i < pendingWrites.length; i += 400) {
    const chunk = pendingWrites.slice(i, i + 400);
    const batch = db.batch();
    chunk.forEach(({ ref, patch }) => batch.update(ref, patch));
    await batch.commit();
    committed += chunk.length;
    console.log(`Committed ${committed}/${pendingWrites.length} updates...`);
  }

  console.log(`\n✅ Backfill complete: updated ${committed} master_leads documents.`);
  process.exit(0);
}

run().catch(err => {
  console.error('❌ Backfill failed:', err.message);
  process.exit(1);
});
