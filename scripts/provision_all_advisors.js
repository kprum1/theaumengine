'use strict';
/**
 * provision_all_advisors.js
 * Creates clean @theaumengine.com accounts for all advisors
 * and migrates their lead_assignments to the new UIDs.
 *
 * Skips: operator accounts (kosal@fin-tegration.com, kprum1@gmail.com, etc.)
 * Skips: jsteward (already migrated to D8C1LLepDHNiKSEJv2ONHGNr1eh2)
 */

const admin = require('firebase-admin');
admin.initializeApp({ credential: admin.credential.cert(require('./serviceAccountKey.json')) });
const db   = admin.firestore();
const auth = admin.auth();

const DRY_RUN = !process.argv.includes('--apply');
const DEFAULT_MIGRATION_PASS = (process.env.AUM_MIGRATION_PASSWORD || '').trim();

// ── Advisor manifest ─────────────────────────────────────────────────────────
// Format: { oldUid, newEmail, displayName }
// Jeremy Steward already migrated — included here for reference only (skipped).
const ADVISORS = [
  {
    oldUid:      'aRvvb3pm92ZZHCiqxJEsduWRbyx2',
    newEmail:    'jsteward@theaumengine.com',
    displayName: 'Jeremy Steward',
    skip:        true,  // already migrated
  },
  {
    oldUid:      'BQhiSqKW2JM3ycrPQYzeXa640Ku1',
    newEmail:    'ccooper@theaumengine.com',
    displayName: 'Chuck Cooper',
  },
  {
    oldUid:      'Iqo8zz5gTFh967ZokqHCpUp4S2t2',
    newEmail:    'pwight@theaumengine.com',
    displayName: 'Patrick Wight',
  },
  {
    oldUid:      'NzC6fh3sXKVuDmgfPAaaEea3Ovm2',
    newEmail:    'abelly@theaumengine.com',
    displayName: 'Andy Belly',
  },
  {
    oldUid:      'Zd4H7gaNZJdrgXbIWNnM5cSpqdB2',
    newEmail:    'rray@theaumengine.com',
    displayName: 'Ray Uncle',
  },
  {
    oldUid:      'yzTL1YHadINFrMwxCMrrh0fbhZp2',
    newEmail:    'mgermshied@theaumengine.com',
    displayName: 'Matt Germshied',
  },
  {
    oldUid:      'iru1h2jzeKhrwmi5siqM8lt4osn1',
    newEmail:    'jjackson@theaumengine.com',
    displayName: 'Jeremy Jackson',
  },
];

async function migrateAdvisor(advisor) {
  const { oldUid, newEmail, displayName, skip } = advisor;
  if (skip) {
    console.log(`\n⏭  SKIPPING ${displayName} (${newEmail}) — already migrated`);
    return { newEmail, displayName, leads: 272, status: 'skipped' };
  }

  console.log(`\n── Migrating ${displayName} ──────────────────────────`);

  // Step 1: Create or get Firebase Auth user
  let newUser;
  try {
    newUser = await auth.getUserByEmail(newEmail);
    console.log(`  ℹ️  Auth user already exists — UID: ${newUser.uid}`);
  } catch (e) {
    if (e.code === 'auth/user-not-found') {
      if (!DEFAULT_MIGRATION_PASS) {
        throw new Error(`AUM_MIGRATION_PASSWORD env var is required to create new user ${newEmail}`);
      }
      newUser = await auth.createUser({
        email: newEmail, password: DEFAULT_MIGRATION_PASS,
        displayName, emailVerified: true,
      });
      console.log(`  ✅ Auth user created — UID: ${newUser.uid}`);
    } else { throw e; }
  }
  const newUid = newUser.uid;

  // Step 2: Copy advisor_pool doc
  const oldPool = await db.collection('advisor_pool').doc(oldUid).get();
  if (oldPool.exists) {
    await db.collection('advisor_pool').doc(newUid).set({
      ...oldPool.data(), uid: newUid, email: newEmail, updatedAt: new Date().toISOString(),
    }, { merge: true });
    console.log(`  ✅ advisor_pool copied`);
  }

  // Step 3: Copy user sub-docs
  for (const docName of ['nicheProfile', 'nicheAnswers', 'icpConfig', 'advisorProfile']) {
    try {
      const snap = await db.collection('users').doc(oldUid).collection('data').doc(docName).get();
      if (snap.exists) {
        await db.collection('users').doc(newUid).collection('data').doc(docName).set(snap.data());
      }
    } catch (e) { /* sub-doc may not exist — skip silently */ }
  }
  console.log(`  ✅ User sub-docs copied`);

  // Step 4: Migrate lead_assignments
  const snap = await db.collection('lead_assignments')
    .where('ownerUid', '==', oldUid)
    .limit(1000)
    .get();
  console.log(`  📦 lead_assignments to migrate: ${snap.size}`);

  if (snap.size > 0) {
    const BATCH_SIZE = 400;
    let batch = db.batch();
    let count = 0;
    for (const doc of snap.docs) {
      batch.update(doc.ref, { ownerUid: newUid, updatedAt: new Date().toISOString() });
      count++;
      if (count % BATCH_SIZE === 0) {
        await batch.commit();
        batch = db.batch();
      }
    }
    if (count % BATCH_SIZE !== 0) await batch.commit();
    console.log(`  ✅ Migrated ${snap.size} lead_assignments`);
  }

  return { newEmail, displayName, leads: snap.size, newUid, status: 'migrated' };
}

async function run() {
  if (DRY_RUN) {
    console.log(JSON.stringify({ mode: 'dry-run', advisors: ADVISORS.filter(a => !a.skip).map(a => a.newEmail) }, null, 2));
    return;
  }
  console.log('🚀 Starting bulk advisor account migration...\n');
  const results = [];
  for (const advisor of ADVISORS) {
    try {
      const result = await migrateAdvisor(advisor);
      results.push(result);
    } catch (e) {
      console.error(`  ❌ FAILED for ${advisor.displayName}:`, e.message);
      results.push({ ...advisor, status: 'failed', error: e.message });
    }
  }

  console.log('\n\n════════════════════════════════════════');
  console.log('  ✅ MIGRATION COMPLETE');
  console.log('════════════════════════════════════════\n');
  const header = ['Advisor', 'Email', 'Leads', 'Status'];
  console.log(header.join('\t\t'));
  console.log('─'.repeat(80));
  for (const r of results) {
    console.log(`${r.displayName}\t\t${r.newEmail}\t\t${r.leads || 0}\t${r.status}`);
  }
  process.exit(0);
}

run().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
