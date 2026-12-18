#!/usr/bin/env node
'use strict';
/**
 * provision_wave1_and_pilots.js
 * Idempotent provisioning for:
 *  1. Wave 1 advisors (Jeremy Steward, Joe McRae, Steve Rice) — completes users, advisor_pool, advisorProfile
 *  2. Wave 2 placeholder profiles Pilot 1 .. Pilot 10 (Auth + users + advisor_pool + advisorProfile)
 *  3. Wholesaler Pipeline (wholesaler_pipeline/operator_board) entries for Pilot 1 .. Pilot 10
 *  4. Baseline pilot_economics/{uid} documents for Wave 1 & Pilot 1 .. Pilot 10 (non-destructive if exists)
 */

const path  = require('path');
const admin = require('firebase-admin');

const serviceAccount = require(path.join(__dirname, 'serviceAccountKey.json'));
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });

const db   = admin.firestore();
const auth = admin.auth();

const WAVE1 = [
  {
    uid: 'D8C1LLepDHNiKSEJv2ONHGNr1eh2',
    email: 'jsteward@theaumengine.com',
    firstName: 'Jeremy',
    lastName: 'Steward',
    displayName: 'Jeremy Steward',
    firmName: 'Steward Financial',
    defaultCap: 500,
    cohort: 'Wave-1',
    eligibleDefault: true,
  },
  {
    uid: 'DfW6bzeWrPfn8JytU8Qfi4BBwl62',
    email: 'jmcrae@theaumengine.com',
    firstName: 'Joe',
    lastName: 'McRae',
    displayName: 'Joe McRae',
    firmName: 'Vantage Point Wealth Management',
    defaultCap: 25,
    cohort: 'Wave-1',
    eligibleDefault: false,
  },
  {
    uid: 'oL063u1XCJSptUADche2mfQF1On2',
    email: 'srice@theaumengine.com',
    firstName: 'Steve',
    lastName: 'Rice',
    displayName: 'Steve Rice',
    firmName: '',
    defaultCap: 25,
    cohort: 'Wave-1',
    eligibleDefault: false,
  },
];

const DRY_RUN = !process.argv.includes('--apply');
const WAVE2_PILOT_PASSWORD = (process.env.WAVE2_PILOT_PASSWORD || '').trim();

const WAVE2_PILOTS = Array.from({ length: 10 }, (_, idx) => {
  const num = idx + 1;
  return {
    num,
    id: `wave2_pilot_${num}`,
    email: `pilot${num}@theaumengine.com`,
    firstName: 'Pilot',
    lastName: String(num),
    displayName: `Pilot ${num}`,
    firmName: `Pilot ${num} (Pending Name)`,
    cohort: 'Wave-2',
  };
});

async function ensureEconomicsDoc(uid, cohort, now) {
  const ref = db.collection('pilot_economics').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) {
    await ref.set({
      uid,
      cohort,
      deliveryHours: 0,
      dataCostUsd: 0,
      meetingsHeld: 0,
      updatedAt: now,
      updatedBy: 'provision_wave1_and_pilots.js',
    });
    return 'created';
  }
  return 'exists';
}

async function ensureWave1(adv, now) {
  const userRef = db.collection('users').doc(adv.uid);
  const poolRef = db.collection('advisor_pool').doc(adv.uid);
  const profRef = userRef.collection('data').doc('advisorProfile');

  await userRef.set({
    uid: adv.uid,
    email: adv.email,
    displayName: adv.displayName,
    role: 'advisor',
    operator: false,
    masterAdmin: false,
    status: 'active',
    pilotCohort: adv.cohort,
    updatedAt: now,
  }, { merge: true });

  const poolSnap = await poolRef.get();
  const existingPool = poolSnap.exists ? poolSnap.data() : {};
  await poolRef.set({
    uid: adv.uid,
    email: adv.email,
    displayName: adv.displayName,
    name: adv.displayName,
    ...(adv.firmName ? { firmName: existingPool.firmName || adv.firmName } : {}),
    role: 'advisor',
    status: existingPool.status || 'active',
    pilotAdvisor: true,
    pilotCohort: adv.cohort,
    activeLeadCap: existingPool.activeLeadCap ?? adv.defaultCap,
    currentLeadCount: existingPool.currentLeadCount ?? 0,
    calendarCapacity: existingPool.calendarCapacity ?? 8,
    nicheIds: Array.isArray(existingPool.nicheIds) ? existingPool.nicheIds : [],
    eligibleForRouting: typeof existingPool.eligibleForRouting === 'boolean'
      ? existingPool.eligibleForRouting
      : adv.eligibleDefault,
    updatedAt: now,
  }, { merge: true });

  const profSnap = await profRef.get();
  const existingProf = profSnap.exists ? profSnap.data() : {};
  await profRef.set({
    uid: adv.uid,
    firstName: existingProf.firstName || adv.firstName,
    lastName: existingProf.lastName || adv.lastName,
    displayName: adv.displayName,
    email: adv.email,
    ...(adv.firmName ? { firmName: existingProf.firmName || adv.firmName } : {}),
    advisorType: existingProf.advisorType || 'Independent RIA',
    activeLeadCap: existingProf.activeLeadCap ?? adv.defaultCap,
    calendarCapacity: existingProf.calendarCapacity ?? 8,
    pilotAdvisor: true,
    pilotCohort: adv.cohort,
    updatedAt: now,
  }, { merge: true });

  const econStatus = await ensureEconomicsDoc(adv.uid, adv.cohort, now);
  console.log(`  ✅ Wave 1: ${adv.displayName} (${adv.email}) | UID=${adv.uid} | econ=${econStatus}`);
}

async function ensureWave2Pilot(p, now) {
  let user;
  let authAction;
  try {
    user = await auth.getUserByEmail(p.email);
    await auth.updateUser(user.uid, {
      displayName: p.displayName,
      ...(WAVE2_PILOT_PASSWORD ? { password: WAVE2_PILOT_PASSWORD } : {}),
      emailVerified: true,
    });
    authAction = 'updated';
  } catch (e) {
    if (e.code === 'auth/user-not-found') {
      if (!WAVE2_PILOT_PASSWORD) {
        throw new Error(`WAVE2_PILOT_PASSWORD env var is required to create new user ${p.email}`);
      }
      user = await auth.createUser({
        email: p.email,
        password: WAVE2_PILOT_PASSWORD,
        displayName: p.displayName,
        emailVerified: true,
      });
      authAction = 'created';
    } else {
      throw e;
    }
  }

  await auth.setCustomUserClaims(user.uid, { role: 'advisor', operator: false, masterAdmin: false });

  const uid = user.uid;
  const userRef = db.collection('users').doc(uid);
  const poolRef = db.collection('advisor_pool').doc(uid);
  const profRef = userRef.collection('data').doc('advisorProfile');

  await userRef.set({
    uid,
    email: p.email,
    displayName: p.displayName,
    role: 'advisor',
    operator: false,
    masterAdmin: false,
    status: 'pending_onboarding',
    pilotCohort: p.cohort,
    updatedAt: now,
  }, { merge: true });

  const poolSnap = await poolRef.get();
  const existingPool = poolSnap.exists ? poolSnap.data() : {};
  await poolRef.set({
    uid,
    email: p.email,
    displayName: existingPool.displayName || p.displayName,
    name: existingPool.name || p.displayName,
    firmName: existingPool.firmName || p.firmName,
    role: 'advisor',
    status: existingPool.status || 'pending_onboarding',
    pilotAdvisor: true,
    pilotCohort: p.cohort,
    nicheIds: Array.isArray(existingPool.nicheIds) ? existingPool.nicheIds : [],
    geography: existingPool.geography || '',
    activeLeadCap: existingPool.activeLeadCap ?? 25,
    currentLeadCount: existingPool.currentLeadCount ?? 0,
    calendarCapacity: existingPool.calendarCapacity ?? 8,
    eligibleForRouting: typeof existingPool.eligibleForRouting === 'boolean'
      ? existingPool.eligibleForRouting
      : false,
    updatedAt: now,
  }, { merge: true });

  await profRef.set({
    uid,
    firstName: p.firstName,
    lastName: p.lastName,
    displayName: p.displayName,
    email: p.email,
    firmName: p.firmName,
    advisorType: 'Independent RIA',
    nicheIds: Array.isArray(existingPool.nicheIds) ? existingPool.nicheIds : [],
    activeLeadCap: 25,
    calendarCapacity: 8,
    pilotAdvisor: true,
    pilotCohort: p.cohort,
    onboardingComplete: false,
    updatedAt: now,
  }, { merge: true });

  const econStatus = await ensureEconomicsDoc(uid, p.cohort, now);
  console.log(`  ✅ Wave 2: ${p.displayName} (${p.email}) | UID=${uid} | auth=${authAction} | econ=${econStatus}`);
  return { ...p, uid };
}

async function syncWholesalerPipeline(pilots, now) {
  const ref = db.collection('wholesaler_pipeline').doc('operator_board');
  const snap = await ref.get();
  const existing = (snap.exists && Array.isArray(snap.data().items)) ? snap.data().items : [];
  const byId = new Map(existing.map(item => [item.id, item]));

  for (const p of pilots) {
    if (!byId.has(p.id)) {
      byId.set(p.id, {
        id: p.id,
        advisor: p.displayName,
        channel: 'Wholesaler Intro',
        stage: 'Target Advisor / Firm',
        products: 'TBD — Wave 2 Pilot',
        notes: `Wave 2 waiting team #${p.num} — account ${p.email} (UID ${p.uid}), awaiting advisor/firm name, niche & booking link`,
        isSample: false,
        pilotUid: p.uid,
      });
    }
  }

  const items = Array.from(byId.values());
  await ref.set({
    items,
    updatedAt: now,
    updatedBy: 'provision_wave1_and_pilots.js',
  }, { merge: true });
  console.log(`  ✅ wholesaler_pipeline/operator_board synced (${items.length} total items)`);
}

async function main() {
  if (DRY_RUN) {
    console.log(JSON.stringify({ mode: 'dry-run', wave1: WAVE1.map(a => a.email), wave2: WAVE2_PILOTS.map(p => p.email) }, null, 2));
    return;
  }
  const now = new Date().toISOString();
  console.log('\n── Wave 1 Profile Completion ────────────────────────────');
  for (const adv of WAVE1) {
    await ensureWave1(adv, now);
  }

  console.log('\n── Wave 2 Pilot 1–10 Provisioning ───────────────────────');
  const provisioned = [];
  for (const p of WAVE2_PILOTS) {
    provisioned.push(await ensureWave2Pilot(p, now));
  }

  console.log('\n── Wholesaler Pipeline Sync ─────────────────────────────');
  await syncWholesalerPipeline(provisioned, now);

  console.log('\n✅ Wave 1 & Pilot 1–10 provisioning complete.');
  process.exit(0);
}

main().catch(err => {
  console.error('❌ Provisioning failed:', err);
  process.exit(1);
});
