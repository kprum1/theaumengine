#!/usr/bin/env node
'use strict';

/**
 * Click Contacts — Provision 5 Mock MN Real Estate Pilot Seats (demo1..demo5)
 * Each seat receives:
 *   - Firebase Auth user (emailVerified: true)
 *   - advisor_pool/{uid} (vertical: 'real_estate', serviceStates: ['MN'], eligibleForRouting: false)
 *   - advisor_settings/{uid} (activeVertical: 'real_estate', bookingLink)
 *   - users/{uid}/data/advisorProfile
 *   - 10 distinct REAL callable MN $1M+ master_leads (real phone + GIS property specs)
 *     in lead_assignments (idempotent doc IDs; does not lock master_leads away from real paid seats)
 *
 * Usage:
 *   node scripts/provision_re_pilot_seats.js --dry-run
 *   node scripts/provision_re_pilot_seats.js --apply
 */

const path = require('path');
const admin = require(path.join(__dirname, '../functions/node_modules/firebase-admin'));

const saPath = path.join(__dirname, 'serviceAccountKey.json');
if (!admin.apps.length) {
  admin.initializeApp({ credential: admin.credential.cert(require(saPath)) });
}
const db = admin.firestore();
const auth = admin.auth();

const DRY_RUN = !process.argv.includes('--apply');
const CALLABLE_PER_SEAT = 10;
const FULL_SPEC_PER_SEAT = 10;
const DEMO_PASSWORD = process.env.CC_DEMO_PASSWORD || 'ClickDemo#2026!';

const PILOT_SEATS = [
  {
    slug: 'demo1',
    email: 'demo1@clickcontacts.com',
    displayName: 'Elena Lindholm',
    firmName: 'Lake Minnetonka Luxury Group',
    preferredCities: ['Wayzata', 'Orono', 'Excelsior', 'Deephaven', 'Shorewood'],
    specCities: ['Stillwater', 'Dellwood', 'Afton', 'Lake Elmo', 'Mahtomedi', 'Prior Lake'],
    nicheIds: ['re-high-equity', 're-relocation'],
    office: { city: 'Wayzata', state: 'MN' },
    plan: 'solo',
    cap: 25,
  },
  {
    slug: 'demo2',
    email: 'demo2@clickcontacts.com',
    displayName: 'Marcus Sterling',
    firmName: 'Twin Cities Multifamily Partners',
    preferredCities: ['Edina', 'Minneapolis', 'St Louis Park', 'Golden Valley'],
    specCities: ['North Oaks', 'Saint Paul', 'Mendota Heights', 'Sunfish Lake', 'Shoreview'],
    nicheIds: ['re-developers', 're-high-equity'],
    office: { city: 'Edina', state: 'MN' },
    plan: 'team',
    cap: 75,
  },
  {
    slug: 'demo3',
    email: 'demo3@clickcontacts.com',
    displayName: 'Sofia Alvarez',
    firmName: 'Carver County Estates Team',
    preferredCities: ['Chanhassen', 'Chaska', 'Victoria', 'Waconia'],
    specCities: ['Chanhassen', 'Chaska', 'Victoria', 'Waconia', 'Carver'],
    nicheIds: ['re-high-equity', 're-expired-fsbo'],
    office: { city: 'Chanhassen', state: 'MN' },
    plan: 'team',
    cap: 75,
  },
  {
    slug: 'demo4',
    email: 'demo4@clickcontacts.com',
    displayName: 'David Okafor',
    firmName: 'West Metro Relocation Advisors',
    preferredCities: ['Minnetonka', 'Plymouth', 'Eden Prairie', 'Medina'],
    specCities: ['Prior Lake', 'Lakeville', 'Savage', 'Shakopee', 'Credit River'],
    nicheIds: ['re-relocation', 're-high-equity'],
    office: { city: 'Minnetonka', state: 'MN' },
    plan: 'solo',
    cap: 25,
  },
  {
    slug: 'demo5',
    email: 'demo5@clickcontacts.com',
    displayName: 'Hannah Lindstrom',
    firmName: 'Northstar Probate & Downsizing',
    preferredCities: ['Wayzata', 'Minnetonka', 'Edina', 'Mound', 'Hopkins'],
    specCities: ['White Bear Lake', 'Woodbury', 'Eagan', 'Rosemount', 'Jordan'],
    nicheIds: ['re-probate', 're-high-equity'],
    office: { city: 'Wayzata', state: 'MN' },
    plan: 'solo',
    cap: 25,
  },
];

async function ensureAuthUser(seat) {
  try {
    const existing = await auth.getUserByEmail(seat.email);
    await auth.updateUser(existing.uid, {
      displayName: seat.displayName,
      emailVerified: true,
      password: DEMO_PASSWORD,
    });
    return { uid: existing.uid, created: false };
  } catch (err) {
    if (err?.code !== 'auth/user-not-found') throw err;
    const created = await auth.createUser({
      email: seat.email,
      password: DEMO_PASSWORD,
      displayName: seat.displayName,
      emailVerified: true,
    });
    return { uid: created.uid, created: true };
  }
}

async function main() {
  console.log(`\nProvisioning 5 MN Real Estate Pilot Demo Seats (demo1..demo5) | mode=${DRY_RUN ? 'DRY RUN' : 'APPLY'}`);

  // Load MN real_estate leads (callable pool + full-spec GIS estate pool)
  const snap = await db.collection('master_leads')
    .where('vertical', '==', 'real_estate')
    .get();

  const callableMnLeads = [];
  const fullSpecMnLeads = [];
  for (const doc of snap.docs) {
    const d = doc.data() || {};
    if (String(d.state || '').toUpperCase() !== 'MN') continue;
    if (d.doNotContact === true || d.suppressed === true) continue;
    const hasName = Boolean(d.firstName || d.fullName);
    const hasAddr = Boolean(d.propertyAddress || d.address);
    if (!hasName || !hasAddr) continue;

    if (d.phone && String(d.phone).trim()) {
      callableMnLeads.push({ id: doc.id, data: d });
    }
    if (Number(d.sqft) > 0 && Number(d.buildYear) > 0 && (Number(d.annualTax) > 0 || Number(d.lotAcres) > 0)) {
      fullSpecMnLeads.push({ id: doc.id, data: d });
    }
  }

  // Prefer callable leads with richest GIS fields (annualTax, lotAcres/lotSqFt, buildYear) + email + value
  callableMnLeads.sort((a, b) => {
    const scoreA = (a.data.sqft ? 6 : 0) + (a.data.annualTax ? 3 : 0) + (a.data.lotAcres || a.data.lotSqFt ? 2 : 0) + (a.data.email ? 1 : 0) + (a.data.buildYear ? 1 : 0);
    const scoreB = (b.data.sqft ? 6 : 0) + (b.data.annualTax ? 3 : 0) + (b.data.lotAcres || b.data.lotSqFt ? 2 : 0) + (b.data.email ? 1 : 0) + (b.data.buildYear ? 1 : 0);
    if (scoreB !== scoreA) return scoreB - scoreA;
    return Number(b.data.homeValue || 0) - Number(a.data.homeValue || 0);
  });

  // Prefer GIS estates with beds + baths + annualTax + schoolDistrict + subdivision + high homeValue
  fullSpecMnLeads.sort((a, b) => {
    const specA = (a.data.beds ? 3 : 0) + (a.data.baths ? 2 : 0) + (a.data.annualTax ? 2 : 0) + (a.data.salePrice ? 1 : 0) + (a.data.subdivision ? 1 : 0);
    const specB = (b.data.beds ? 3 : 0) + (b.data.baths ? 2 : 0) + (b.data.annualTax ? 2 : 0) + (b.data.salePrice ? 1 : 0) + (b.data.subdivision ? 1 : 0);
    if (specB !== specA) return specB - specA;
    return Number(b.data.homeValue || 0) - Number(a.data.homeValue || 0);
  });

  console.log(`Found ${callableMnLeads.length} callable MN leads & ${fullSpecMnLeads.length} full-spec MN GIS estates.`);
  if (callableMnLeads.length < PILOT_SEATS.length * CALLABLE_PER_SEAT) {
    throw new Error(`Need at least ${PILOT_SEATS.length * CALLABLE_PER_SEAT} callable MN leads, found ${callableMnLeads.length}`);
  }
  if (fullSpecMnLeads.length < PILOT_SEATS.length * FULL_SPEC_PER_SEAT) {
    throw new Error(`Need at least ${PILOT_SEATS.length * FULL_SPEC_PER_SEAT} full-spec MN GIS leads, found ${fullSpecMnLeads.length}`);
  }

  const usedLeadIds = new Set();
  const now = new Date().toISOString();
  const summary = [];

  for (const seat of PILOT_SEATS) {
    const prefSet = new Set(seat.preferredCities.map(c => c.toLowerCase()));
    const specSet = new Set((seat.specCities || []).map(c => c.toLowerCase()));
    const picked = [];
    let specCount = 0;
    let callCount = 0;

    // 1) Pick 10 full-spec GIS estates (prefer seat's specCities)
    for (const item of fullSpecMnLeads) {
      if (specCount >= FULL_SPEC_PER_SEAT) break;
      if (usedLeadIds.has(item.id)) continue;
      if (specSet.has(String(item.data.city || '').toLowerCase())) {
        picked.push(item);
        usedLeadIds.add(item.id);
        specCount++;
      }
    }
    for (const item of fullSpecMnLeads) {
      if (specCount >= FULL_SPEC_PER_SEAT) break;
      if (usedLeadIds.has(item.id)) continue;
      picked.push(item);
      usedLeadIds.add(item.id);
      specCount++;
    }

    // 2) Pick 10 callable MN leads (prefer seat's preferredCities)
    for (const item of callableMnLeads) {
      if (callCount >= CALLABLE_PER_SEAT) break;
      if (usedLeadIds.has(item.id)) continue;
      if (prefSet.has(String(item.data.city || '').toLowerCase())) {
        picked.push(item);
        usedLeadIds.add(item.id);
        callCount++;
      }
    }
    for (const item of callableMnLeads) {
      if (callCount >= CALLABLE_PER_SEAT) break;
      if (usedLeadIds.has(item.id)) continue;
      picked.push(item);
      usedLeadIds.add(item.id);
      callCount++;
    }

    if (DRY_RUN) {
      summary.push({
        email: seat.email,
        firmName: seat.firmName,
        leadsSelected: picked.length,
        cities: [...new Set(picked.map(x => x.data.city))],
        withSqft: picked.filter(x => x.data.sqft).length,
      });
      continue;
    }

    const { uid, created } = await ensureAuthUser(seat);

    await db.collection('advisor_pool').doc(uid).set({
      uid,
      email: seat.email,
      displayName: seat.displayName,
      app: 'click_contacts',
      vertical: 'real_estate',
      firmName: seat.firmName,
      nicheIds: seat.nicheIds,
      licensedStates: ['MN'],
      serviceStates: ['MN'],
      plan: seat.plan,
      routingTier: seat.plan === 'team' ? 'team' : 'standard',
      subscriptionStatus: 'active',
      activeLeadCap: seat.cap,
      activeLeadCount: picked.length,
      calendarCapacity: 10,
      capPolicy: 'hard',
      eligibleForRouting: false, // Keep mock pilot seats out of automated production routing cron
      cohort: 'Demo-RE-Pilot-2026',
      pilotAdvisor: true,
      onboardingComplete: true,
      createdAt: now,
      updatedAt: now,
    }, { merge: true });

    await db.collection('advisor_settings').doc(uid).set({
      uid,
      activeVertical: 'real_estate',
      bookingLink: `https://calendly.com/clickcontacts-${seat.slug}/15min`,
      bookingLinkUpdatedAt: now,
      verticalUpdatedAt: now,
      updatedAt: now,
    }, { merge: true });

    await db.collection('users').doc(uid).collection('data').doc('advisorProfile').set({
      uid,
      email: seat.email,
      vertical: 'real_estate',
      advisorType: 'Real Estate Agent / Team',
      firmName: seat.firmName,
      licensedStates: ['MN'],
      officeLocations: [seat.office],
      nicheIds: seat.nicheIds,
      activeLeadCap: seat.cap,
      calendarCapacity: 10,
      updatedAt: now,
    }, { merge: true });

    // Cleanly replace prior pilot_re assignments for this uid before writing updated 20-lead set
    const existingAssigns = await db.collection('lead_assignments').where('ownerUid', '==', uid).get();
    const keepIds = new Set(picked.map(lead => `pilot_re_${seat.slug}_${lead.id}`));
    const batch = db.batch();
    for (const doc of existingAssigns.docs) {
      if (doc.id.startsWith(`pilot_re_${seat.slug}_`) && !keepIds.has(doc.id)) {
        batch.delete(doc.ref);
      }
    }
    for (let i = 0; i < picked.length; i++) {
      const lead = picked[i];
      const assignDocId = `pilot_re_${seat.slug}_${lead.id}`;
      batch.set(db.collection('lead_assignments').doc(assignDocId), {
        masterLeadId: lead.id,
        ownerUid: uid,
        advisorUid: uid,
        ownershipStatus: 'active',
        assignedBy: 'provision_re_pilot_seats_v2',
        status: i < 2 ? 'Engaged' : (i < 5 ? 'Contacted' : 'New'),
        advisorStatus: i < 2 ? 'Engaged' : (i < 5 ? 'Contacted' : 'New'),
        priorityScore: lead.data.priorityScore || 85,
        assignedAt: now,
        updatedAt: now,
      }, { merge: true });
    }
    await batch.commit();

    summary.push({
      email: seat.email,
      uid,
      authCreated: created,
      firmName: seat.firmName,
      plan: seat.plan,
      leadsAssigned: picked.length,
      cities: [...new Set(picked.map(x => x.data.city))],
      withSqft: picked.filter(x => x.data.sqft).length,
      withPhone: picked.filter(x => x.data.phone).length,
    });
  }

  console.log(JSON.stringify({ mode: DRY_RUN ? 'dry-run' : 'applied', seats: summary }, null, 2));
  process.exit(0);
}

main().catch(err => {
  console.error('Pilot seat provisioning failed:', err.message);
  process.exit(1);
});
