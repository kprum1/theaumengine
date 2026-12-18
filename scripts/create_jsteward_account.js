'use strict';
/**
 * create_jsteward_account.js
 * Creates a fresh Firebase Auth account for Jeremy Steward and migrates
 * all 272 lead_assignments + advisor_pool doc to the new UID.
 *
 * New credentials:
 *   Email:    jsteward@theaumengine.com
 *   Password: set via JSTEWARD_PASSWORD env var (required only with --apply)
 */

const admin = require('firebase-admin');
admin.initializeApp({ credential: admin.credential.cert(require('./serviceAccountKey.json')) });

const db    = admin.firestore();
const auth  = admin.auth();

const DRY_RUN   = !process.argv.includes('--apply');
const OLD_UID   = 'aRvvb3pm92ZZHCiqxJEsduWRbyx2'; // jsteward236@gmail.com
const NEW_EMAIL = 'jsteward@theaumengine.com';
const NEW_PASS  = (process.env.JSTEWARD_PASSWORD || '').trim();

async function run() {
  if (DRY_RUN) {
    console.log(JSON.stringify({ mode: 'dry-run', targetEmail: NEW_EMAIL, oldUid: OLD_UID }, null, 2));
    return;
  }
  // ── Step 1: Create new Firebase Auth user ──────────────────────────────
  console.log('Step 1: Creating new Firebase Auth user...');
  let newUser;
  try {
    // Check if already exists
    newUser = await auth.getUserByEmail(NEW_EMAIL);
    console.log('  ℹ️  User already exists — UID:', newUser.uid);
  } catch (e) {
    if (e.code === 'auth/user-not-found') {
      if (!NEW_PASS) {
        throw new Error('JSTEWARD_PASSWORD env var is required to create the new user.');
      }
      newUser = await auth.createUser({
        email:         NEW_EMAIL,
        password:      NEW_PASS,
        displayName:   'Jeremy Steward',
        emailVerified: true,
      });
      console.log('  ✅ Created new user — UID:', newUser.uid);
    } else {
      throw e;
    }
  }
  const NEW_UID = newUser.uid;
  console.log(`  Old UID: ${OLD_UID}`);
  console.log(`  New UID: ${NEW_UID}`);

  // ── Step 2: Copy advisor_pool doc ──────────────────────────────────────
  console.log('\nStep 2: Copying advisor_pool doc...');
  const oldPoolDoc = await db.collection('advisor_pool').doc(OLD_UID).get();
  if (oldPoolDoc.exists) {
    await db.collection('advisor_pool').doc(NEW_UID).set({
      ...oldPoolDoc.data(),
      uid:         NEW_UID,
      email:       NEW_EMAIL,
      updatedAt:   new Date().toISOString(),
    }, { merge: true });
    console.log('  ✅ advisor_pool copied');
  } else {
    // Create fresh advisor_pool
    await db.collection('advisor_pool').doc(NEW_UID).set({
      uid:               NEW_UID,
      email:             NEW_EMAIL,
      displayName:       'Jeremy Steward',
      geography:         'Minneapolis',
      nicheIds:          ['all'],
      activeLeadCap:     500,
      eligibleForRouting: true,
      createdAt:         new Date().toISOString(),
      updatedAt:         new Date().toISOString(),
    });
    console.log('  ✅ advisor_pool created fresh');
  }

  // ── Step 3: Copy user sub-docs (nicheProfile, icpConfig, etc.) ─────────
  console.log('\nStep 3: Copying user sub-docs...');
  const subDocs = ['nicheProfile', 'nicheAnswers', 'icpConfig', 'advisorProfile'];
  for (const docName of subDocs) {
    try {
      const snap = await db.collection('users').doc(OLD_UID).collection('data').doc(docName).get();
      if (snap.exists) {
        await db.collection('users').doc(NEW_UID).collection('data').doc(docName).set(snap.data());
        console.log(`  ✅ Copied users/${docName}`);
      }
    } catch (e) {
      console.log(`  ℹ️  Skipping ${docName}: ${e.message}`);
    }
  }

  // ── Step 4: Migrate all lead_assignments to new UID ────────────────────
  console.log('\nStep 4: Migrating lead_assignments...');
  const snap = await db.collection('lead_assignments')
    .where('ownerUid', '==', OLD_UID)
    .limit(1000)
    .get();

  console.log(`  Found ${snap.size} lead_assignments to migrate`);

  if (snap.size === 0) {
    console.error('  ❌ No assignments found for old UID — check OLD_UID value');
    process.exit(1);
  }

  // Batch write (500 per batch max)
  const BATCH_SIZE = 400;
  let batched = 0;
  let batchNum = 0;
  let batch = db.batch();

  for (const doc of snap.docs) {
    batch.update(doc.ref, {
      ownerUid:  NEW_UID,
      updatedAt: new Date().toISOString(),
    });
    batched++;
    if (batched % BATCH_SIZE === 0) {
      await batch.commit();
      batchNum++;
      console.log(`  Committed batch ${batchNum} (${batched} docs)`);
      batch = db.batch();
    }
  }
  // Commit remainder
  if (batched % BATCH_SIZE !== 0) {
    await batch.commit();
    console.log(`  Committed final batch (${snap.size} total docs migrated)`);
  }

  console.log(`\n✅ MIGRATION COMPLETE`);
  console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
  console.log(`  New Email:    ${NEW_EMAIL}`);
  console.log(`  New UID:      ${NEW_UID}`);
  console.log(`  Leads migrated: ${snap.size}/272`);
  console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
  console.log(`\nTell Jeremy to log in with email ${NEW_EMAIL} and the password provided out-of-band.`);

  process.exit(0);
}

run().catch(e => {
  console.error('❌ Script failed:', e.message);
  process.exit(1);
});
