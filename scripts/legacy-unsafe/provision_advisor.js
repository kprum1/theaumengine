'use strict';
/**
 * provision_advisor.js
 * Reusable CLI to provision any advisor (Gmail or firm email) in Firebase Auth + Firestore.
 * Usage:
 *   node scripts/provision_advisor.js --email "user@domain.com" --name "Full Name" --password "tempPass" [--role advisor]
 */

const path = require('path');
const admin = require('firebase-admin');

const serviceAccount = require(path.join(__dirname, 'serviceAccountKey.json'));
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });

const db   = admin.firestore();
const auth = admin.auth();

function getArg(flag, fallback = '') {
  const idx = process.argv.indexOf(flag);
  return (idx !== -1 && process.argv[idx + 1]) ? process.argv[idx + 1] : fallback;
}

async function main() {
  const email       = getArg('--email').trim().toLowerCase();
  const displayName = getArg('--name').trim();
  const password    = getArg('--password').trim();
  const role        = getArg('--role', 'advisor').trim().toLowerCase();

  if (!email || !displayName || !password) {
    console.error('Usage: node scripts/provision_advisor.js --email <email> --name <name> --password <password> [--role advisor]');
    process.exit(1);
  }

  let user;
  try {
    user = await auth.getUserByEmail(email);
    await auth.updateUser(user.uid, { password, displayName, emailVerified: true });
    console.log(`Updated existing Auth user: ${email} (UID: ${user.uid})`);
  } catch (e) {
    if (e.code === 'auth/user-not-found') {
      user = await auth.createUser({ email, password, displayName, emailVerified: true });
      console.log(`Created Auth user: ${email} (UID: ${user.uid})`);
    } else {
      throw e;
    }
  }

  const isOp = role === 'operator';
  await auth.setCustomUserClaims(user.uid, { role, operator: isOp, masterAdmin: isOp });

  const now = new Date().toISOString();
  await db.collection('users').doc(user.uid).set({
    uid: user.uid,
    email,
    displayName,
    role,
    operator: isOp,
    masterAdmin: isOp,
    status: 'active',
    updatedAt: now,
  }, { merge: true });

  await db.collection('advisor_pool').doc(user.uid).set({
    uid: user.uid,
    email,
    displayName,
    role,
    status: 'active',
    maxCapacity: 25,
    currentLoad: 0,
    updatedAt: now,
  }, { merge: true });

  console.log(`Provisioned Firestore users/${user.uid} & advisor_pool/${user.uid} (role=${role})`);
  process.exit(0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
