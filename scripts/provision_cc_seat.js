#!/usr/bin/env node
'use strict';

/**
 * Click Contacts — Provision Individual Real Estate Seat
 * Creates or updates:
 *   - Firebase Auth user (emailVerified: true)
 *   - advisor_pool/{uid} (app: 'click_contacts', vertical: 'real_estate')
 *   - advisor_settings/{uid} (activeVertical: 'real_estate', bookingLink)
 *   - users/{uid}/data/advisorProfile
 *   - 20 distinct unassigned REAL MN $1M+ master_leads (10 callable + 10 full-spec GIS estates)
 *
 * Usage:
 *   CC_SEAT_PASSWORD="..." node scripts/provision_cc_seat.js --email "jamiekeelin@clickcontacts.com" --name "Jamie Keelin" --dry-run
 *   CC_SEAT_PASSWORD="..." node scripts/provision_cc_seat.js --email "jamiekeelin@clickcontacts.com" --name "Jamie Keelin" --apply
 */

const path = require('path');
const admin = require(path.join(__dirname, '../functions/node_modules/firebase-admin'));

const saPath = path.join(__dirname, 'serviceAccountKey.json');
if (!admin.apps.length) {
  admin.initializeApp({ credential: admin.credential.cert(require(saPath)) });
}
const db = admin.firestore();
const auth = admin.auth();

function getArg(flag, fallback = '') {
  const idx = process.argv.indexOf(flag);
  return (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--'))
    ? process.argv[idx + 1]
    : fallback;
}

const DRY_RUN = !process.argv.includes('--apply');
const EMAIL = getArg('--email').trim().toLowerCase();
const DISPLAY_NAME = getArg('--name').trim();
const FIRM_NAME = getArg('--firm', 'Click Suite Real Estate Team').trim();
const PLAN = getArg('--plan', 'team').trim().toLowerCase();
const CAP = Number(getArg('--cap', '50')) || 50;
const CALLABLE_COUNT = Number(getArg('--callable', '10'));
const FULL_SPEC_COUNT = Number(getArg('--full-spec', '10'));
const PASSWORD = (process.env.CC_SEAT_PASSWORD || getArg('--password')).trim();

const PREFERRED_CALLABLE_CITIES = [
  'wayzata', 'edina', 'minnetonka', 'orono', 'excelsior', 'deephaven',
  'shorewood', 'plymouth', 'eden prairie', 'chanhassen', 'minneapolis',
];
const PREFERRED_SPEC_CITIES = [
  'wayzata', 'edina', 'north oaks', 'stillwater', 'chanhassen', 'prior lake',
  'dellwood', 'white bear lake', 'mendota heights', 'sunfish lake', 'lakeville',
];

async function ensureAuthUser(email, displayName, password) {
  try {
    const existing = await auth.getUserByEmail(email);
    await auth.updateUser(existing.uid, {
      displayName,
      emailVerified: true,
      ...(password ? { password } : {}),
    });
    return { uid: existing.uid, created: false };
  } catch (err) {
    if (err?.code !== 'auth/user-not-found') throw err;
    if (!password) throw new Error('Password is required when creating a new Firebase Auth user.');
    const created = await auth.createUser({
      email,
      password,
      displayName,
      emailVerified: true,
    });
    return { uid: created.uid, created: true };
  }
}

async function main() {
  if (!EMAIL || !DISPLAY_NAME) {
    console.error('Usage: CC_SEAT_PASSWORD="..." node scripts/provision_cc_seat.js --email <email> --name "<Full Name>" [--apply]');
    process.exit(1);
  }
  if (!DRY_RUN && !PASSWORD) {
    console.error('Error: CC_SEAT_PASSWORD (or --password) is required with --apply.');
    process.exit(1);
  }

  const slug = EMAIL.split('@')[0].replace(/[^a-z0-9]+/gi, '').toLowerCase() || 'seat';
  console.log(`\nProvisioning Click Contacts Seat (${EMAIL}) | mode=${DRY_RUN ? 'DRY RUN' : 'APPLY'}`);

  let existingUid = null;
  try {
    const u = await auth.getUserByEmail(EMAIL);
    existingUid = u.uid;
  } catch (e) {
    if (e?.code !== 'auth/user-not-found') throw e;
  }

  const [assignSnap, leadSnap] = await Promise.all([
    db.collection('lead_assignments').get(),
    db.collection('master_leads').where('vertical', '==', 'real_estate').get(),
  ]);

  const assignedToOthers = new Set();
  for (const d of assignSnap.docs) {
    const a = d.data() || {};
    if (!a.masterLeadId) continue;
    if (existingUid && a.ownerUid === existingUid) continue;
    if (d.id.startsWith(`cc_seat_${slug}_`)) continue;
    assignedToOthers.add(a.masterLeadId);
  }

  const callableMnLeads = [];
  const fullSpecMnLeads = [];

  for (const doc of leadSnap.docs) {
    if (assignedToOthers.has(doc.id)) continue;
    const d = doc.data() || {};
    if (String(d.state || '').toUpperCase() !== 'MN') continue;
    if (d.doNotContact === true || d.suppressed === true) continue;
    if (Number(d.homeValue || 0) < 1000000) continue;
    const hasName = Boolean(d.firstName || d.fullName);
    const hasAddr = Boolean(d.propertyAddress || d.address);
    if (!hasName || !hasAddr) continue;

    if (d.phone && String(d.phone).trim()) {
      callableMnLeads.push({ id: doc.id, data: d });
    } else if (Number(d.sqft) > 0 && Number(d.buildYear) > 0 && (Number(d.annualTax) > 0 || Number(d.lotAcres) > 0)) {
      fullSpecMnLeads.push({ id: doc.id, data: d });
    }
  }

  callableMnLeads.sort((a, b) => {
    const scoreA = (a.data.sqft ? 6 : 0) + (a.data.annualTax ? 3 : 0) + (a.data.lotAcres || a.data.lotSqFt ? 2 : 0) + (a.data.email ? 1 : 0) + (a.data.buildYear ? 1 : 0);
    const scoreB = (b.data.sqft ? 6 : 0) + (b.data.annualTax ? 3 : 0) + (b.data.lotAcres || b.data.lotSqFt ? 2 : 0) + (b.data.email ? 1 : 0) + (b.data.buildYear ? 1 : 0);
    if (scoreB !== scoreA) return scoreB - scoreA;
    return Number(b.data.homeValue || 0) - Number(a.data.homeValue || 0);
  });

  fullSpecMnLeads.sort((a, b) => {
    const specA = (a.data.beds ? 3 : 0) + (a.data.baths ? 2 : 0) + (a.data.annualTax ? 2 : 0) + (a.data.salePrice ? 1 : 0) + (a.data.subdivision ? 1 : 0);
    const specB = (b.data.beds ? 3 : 0) + (b.data.baths ? 2 : 0) + (b.data.annualTax ? 2 : 0) + (b.data.salePrice ? 1 : 0) + (b.data.subdivision ? 1 : 0);
    if (specB !== specA) return specB - specA;
    return Number(b.data.homeValue || 0) - Number(a.data.homeValue || 0);
  });

  if (callableMnLeads.length < CALLABLE_COUNT) {
    throw new Error(`Need ${CALLABLE_COUNT} unassigned callable MN $1M+ leads, found ${callableMnLeads.length}`);
  }
  if (fullSpecMnLeads.length < FULL_SPEC_COUNT) {
    throw new Error(`Need ${FULL_SPEC_COUNT} unassigned full-spec MN $1M+ GIS leads, found ${fullSpecMnLeads.length}`);
  }

  const usedIds = new Set();
  const picked = [];
  const callPref = new Set(PREFERRED_CALLABLE_CITIES);
  const specPref = new Set(PREFERRED_SPEC_CITIES);

  let callPicked = 0;
  for (const item of callableMnLeads) {
    if (callPicked >= CALLABLE_COUNT) break;
    if (usedIds.has(item.id)) continue;
    if (callPref.has(String(item.data.city || '').toLowerCase())) {
      picked.push(item);
      usedIds.add(item.id);
      callPicked++;
    }
  }
  for (const item of callableMnLeads) {
    if (callPicked >= CALLABLE_COUNT) break;
    if (usedIds.has(item.id)) continue;
    picked.push(item);
    usedIds.add(item.id);
    callPicked++;
  }

  let specPicked = 0;
  for (const item of fullSpecMnLeads) {
    if (specPicked >= FULL_SPEC_COUNT) break;
    if (usedIds.has(item.id)) continue;
    if (specPref.has(String(item.data.city || '').toLowerCase())) {
      picked.push(item);
      usedIds.add(item.id);
      specPicked++;
    }
  }
  for (const item of fullSpecMnLeads) {
    if (specPicked >= FULL_SPEC_COUNT) break;
    if (usedIds.has(item.id)) continue;
    picked.push(item);
    usedIds.add(item.id);
    specPicked++;
  }

  if (DRY_RUN) {
    console.log(JSON.stringify({
      mode: 'dry-run',
      email: EMAIL,
      displayName: DISPLAY_NAME,
      firmName: FIRM_NAME,
      existingUid,
      leadsSelected: picked.length,
      withPhone: picked.filter(x => x.data.phone).length,
      withSqft: picked.filter(x => Number(x.data.sqft) > 0).length,
      cities: [...new Set(picked.map(x => x.data.city))],
      topProperties: picked.slice(0, 5).map(x => ({
        id: x.id,
        address: x.data.propertyAddress || x.data.address,
        city: x.data.city,
        homeValue: x.data.homeValue,
        sqft: x.data.sqft || null,
        hasPhone: Boolean(x.data.phone),
      })),
    }, null, 2));
    process.exit(0);
  }

  const now = new Date().toISOString();
  const { uid, created } = await ensureAuthUser(EMAIL, DISPLAY_NAME, PASSWORD);
  const nicheIds = ['re-high-equity', 're-relocation', 're-probate'];

  await db.collection('advisor_pool').doc(uid).set({
    uid,
    email: EMAIL,
    displayName: DISPLAY_NAME,
    app: 'click_contacts',
    vertical: 'real_estate',
    firmName: FIRM_NAME,
    nicheIds,
    licensedStates: ['MN'],
    serviceStates: ['MN'],
    plan: PLAN,
    routingTier: PLAN === 'team' ? 'team' : 'standard',
    subscriptionStatus: 'active',
    activeLeadCap: CAP,
    activeLeadCount: picked.length,
    calendarCapacity: 10,
    capPolicy: 'hard',
    eligibleForRouting: false,
    cohort: 'Cohort-2-2026',
    pilotAdvisor: true,
    onboardingComplete: true,
    ...(created ? { createdAt: now } : {}),
    updatedAt: now,
  }, { merge: true });

  await db.collection('advisor_settings').doc(uid).set({
    uid,
    activeVertical: 'real_estate',
    bookingLink: `https://calendly.com/${slug}/15min`,
    bookingLinkUpdatedAt: now,
    verticalUpdatedAt: now,
    updatedAt: now,
  }, { merge: true });

  await db.collection('users').doc(uid).collection('data').doc('advisorProfile').set({
    uid,
    email: EMAIL,
    displayName: DISPLAY_NAME,
    vertical: 'real_estate',
    advisorType: 'Real Estate Agent / Team',
    firmName: FIRM_NAME,
    licensedStates: ['MN'],
    officeLocations: [{ city: 'Minneapolis', state: 'MN' }],
    nicheIds,
    activeLeadCap: CAP,
    calendarCapacity: 10,
    updatedAt: now,
  }, { merge: true });

  if (picked.length > 0) {
    const existingAssigns = await db.collection('lead_assignments').where('ownerUid', '==', uid).get();
    const keepIds = new Set(picked.map(lead => `cc_seat_${slug}_${lead.id}`));
    const batch = db.batch();
    for (const doc of existingAssigns.docs) {
      if (doc.id.startsWith(`cc_seat_${slug}_`) && !keepIds.has(doc.id)) {
        batch.delete(doc.ref);
      }
    }
    for (let i = 0; i < picked.length; i++) {
      const lead = picked[i];
      const assignDocId = `cc_seat_${slug}_${lead.id}`;
      const stage = i < 2 ? 'Engaged' : (i < 5 ? 'Contacted' : 'New');
      batch.set(db.collection('lead_assignments').doc(assignDocId), {
        masterLeadId: lead.id,
        ownerUid: uid,
        advisorUid: uid,
        vertical: 'real_estate',
        ownershipStatus: 'active',
        assignedBy: 'provision_cc_seat_v1',
        status: stage,
        advisorStatus: stage,
        priorityScore: lead.data.priorityScore || 88,
        assignedAt: now,
        updatedAt: now,
      }, { merge: true });
    }
    await batch.commit();
  }

  console.log(JSON.stringify({
    mode: 'applied',
    email: EMAIL,
    displayName: DISPLAY_NAME,
    uid,
    authCreated: created,
    firmName: FIRM_NAME,
    plan: PLAN,
    activeLeadCap: CAP,
    leadsAssigned: picked.length,
    withPhone: picked.filter(x => x.data.phone).length,
    withSqft: picked.filter(x => Number(x.data.sqft) > 0).length,
    cities: [...new Set(picked.map(x => x.data.city))],
  }, null, 2));
  process.exit(0);
}

main().catch(err => {
  console.error('Seat provisioning failed:', err.message);
  process.exit(1);
});
