'use strict';

/**
 * Backfills `advisor_pool/{uid}.serviceStates` (and writes `meta/routing_shards`)
 * so `processRoutingQueue` can shard queries by state + ['ALL'] without missing
 * national/unrestricted advisors.
 *
 * Usage:
 *   node scripts/backfill_advisor_shards.js --dry-run
 *   node scripts/backfill_advisor_shards.js --apply
 */

const fs = require('fs');
const path = require('path');
const admin = require('../functions/node_modules/firebase-admin');
const { computeServiceStates } = require('../functions/lib/routing_sharding');

const APPLY = process.argv.includes('--apply');

async function main() {
  const saPath = path.resolve(__dirname, 'serviceAccountKey.json');
  if (!admin.apps.length) {
    if (fs.existsSync(saPath)) {
      admin.initializeApp({ credential: admin.credential.cert(require(saPath)) });
    } else {
      admin.initializeApp();
    }
  }

  const db = admin.firestore();
  const snap = await db.collection('advisor_pool').get();

  let updatesNeeded = 0;
  let globalCount = 0;
  let stateSpecificCount = 0;

  const pendingWrites = [];
  for (const doc of snap.docs) {
    const data = doc.data() || {};
    const targetStates = computeServiceStates(data.licensedStates);
    if (targetStates.includes('ALL')) globalCount++;
    else stateSpecificCount++;

    const current = Array.isArray(data.serviceStates) ? [...data.serviceStates].sort() : null;
    const same = current &&
      current.length === targetStates.length &&
      current.every((v, idx) => v === targetStates[idx]);

    if (!same) {
      updatesNeeded++;
      pendingWrites.push({ ref: doc.ref, serviceStates: targetStates, uid: doc.id });
    }
  }

  const now = new Date().toISOString();
  if (APPLY && pendingWrites.length > 0) {
    for (let i = 0; i < pendingWrites.length; i += 400) {
      const chunk = pendingWrites.slice(i, i + 400);
      const batch = db.batch();
      for (const item of chunk) {
        batch.set(item.ref, { serviceStates: item.serviceStates, updatedAt: now }, { merge: true });
      }
      await batch.commit();
    }
  }

  if (APPLY) {
    await db.collection('meta').doc('routing_shards').set({
      serviceStatesBackfilled: true,
      totalAdvisors: snap.size,
      globalAdvisors: globalCount,
      stateSpecificAdvisors: stateSpecificCount,
      updatedAt: now,
    }, { merge: true });
  }

  console.log(JSON.stringify({
    mode: APPLY ? 'APPLY' : 'DRY_RUN',
    totalAdvisors: snap.size,
    updatesNeeded,
    globalAdvisors: globalCount,
    stateSpecificAdvisors: stateSpecificCount,
  }, null, 2));
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Backfill failed:', err.message || err);
    process.exit(1);
  });
