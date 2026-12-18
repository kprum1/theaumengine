#!/usr/bin/env node
'use strict';
/**
 * setup_wave1_booking_and_routing.js
 * 1. Saves Cal.com placeholder booking links to advisor_settings/{uid} & advisorProfile for Jeremy, Joe, Steve.
 * 2. Selects 50 exclusive, Action-Ready leads from Kosal's operator holding pool (FvEWqsETjbU602nLfHaJUaUkWkS2)
 *    that are NOT actively assigned to any other advisor:
 *      - Prefers leads with MX-valid, name-matched email (+ phone/LinkedIn)
 *      - Falls back to leads with UNIQUE (non-switchboard) valid 10-digit US phone + clean name
 * 3. Re-routes 25 leads to Joe McRae (DfW6bzeWrPfn8JytU8Qfi4BBwl62) and 25 leads to Steve Rice (oL063u1XCJSptUADche2mfQF1On2).
 *
 * Usage:
 *   node scripts/setup_wave1_booking_and_routing.js --dry-run
 *   node scripts/setup_wave1_booking_and_routing.js
 */

const fs    = require('fs');
const path  = require('path');
const dns   = require('dns').promises;
const admin = require('firebase-admin');

admin.initializeApp({ credential: admin.credential.cert(require('./serviceAccountKey.json')) });
const db = admin.firestore();

const DRY_RUN   = !process.argv.includes('--apply');
const KOSAL_UID = 'FvEWqsETjbU602nLfHaJUaUkWkS2';

const WAVE1_BOOKING = [
  {
    uid: 'D8C1LLepDHNiKSEJv2ONHGNr1eh2',
    name: 'Jeremy Steward',
    email: 'jsteward@theaumengine.com',
    firmName: 'Steward Financial',
    bookingLink: 'https://cal.com/theaumengine/jeremy-steward',
  },
  {
    uid: 'DfW6bzeWrPfn8JytU8Qfi4BBwl62',
    name: 'Joe McRae',
    email: 'jmcrae@theaumengine.com',
    firmName: 'Vantage Point Wealth Management',
    bookingLink: 'https://cal.com/theaumengine/joe-mcrae',
  },
  {
    uid: 'oL063u1XCJSptUADche2mfQF1On2',
    name: 'Steve Rice',
    email: 'srice@theaumengine.com',
    firmName: 'Steve Rice Advisory',
    bookingLink: 'https://cal.com/theaumengine/steve-rice',
  },
];

const SAMPLE_FIXTURE_EMAILS = (() => {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'sample_leads.json'), 'utf8'));
    return new Set(raw.map(x => String(x.email || '').trim().toLowerCase()).filter(Boolean));
  } catch {
    return new Set();
  }
})();

function toStr(v) {
  if (!v) return '';
  if (typeof v === 'object') return String(v.address || v.number || v.raw_number || v.value || v.email || '').trim();
  return String(v).trim();
}

function isUsable(v) {
  const s = toStr(v);
  return s.length > 0 && !s.includes('*') && !s.toLowerCase().includes('masked') && !s.toLowerCase().includes('not_unlocked');
}

function parseValidPhone(raw) {
  const s = toStr(raw);
  if (!s) return null;
  const d = s.replace(/\D/g, '');
  const ten = d.length === 11 && d[0] === '1' ? d.slice(1) : d;
  if (ten.length !== 10) return null;
  if (/^(\d)\1{9}$/.test(ten) || ten.startsWith('000') || ten.slice(3, 6) === '555') return null;
  return { raw: s, norm: ten, formatted: `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}` };
}

const mxCache = {};
async function hasMx(domain) {
  const d = (domain || '').toLowerCase().trim();
  if (!d) return false;
  if (d in mxCache) return mxCache[d];
  for (let i = 0; i < 2; i++) {
    try {
      const recs = await Promise.race([
        dns.resolveMx(d),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3500)),
      ]);
      if (Array.isArray(recs) && recs.length > 0) {
        mxCache[d] = true;
        return true;
      }
    } catch { /* retry */ }
  }
  mxCache[d] = false;
  return false;
}

function isNameMatchedEmail(first, last, email) {
  const local = (email.split('@')[0] || '').toLowerCase().replace(/[^a-z]/g, '');
  const f = (first || '').toLowerCase().replace(/[^a-z]/g, '');
  const l = (last || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!f || !l || !local) return false;
  if (/^(info|contact|office|admin|hello|support|sales|team|mail|comms)/.test(local)) return false;
  if (local.includes(l) || (f.length >= 3 && local.includes(f))) return true;
  if (local.startsWith(f[0]) && local.includes(l.slice(0, 3))) return true;
  return false;
}

async function main() {
  const now = new Date().toISOString();
  console.log(`\n══ Wave 1 Booking Links & 25-Lead Routing (${DRY_RUN ? 'DRY RUN' : 'LIVE'}) ══\n`);

  // Step 1: Booking Links
  for (const adv of WAVE1_BOOKING) {
    if (DRY_RUN) {
      console.log(`  [DRY] Would save advisor_settings/${adv.uid} -> ${adv.bookingLink}`);
    } else {
      await db.collection('advisor_settings').doc(adv.uid).set({
        bookingLink: adv.bookingLink,
        bookingLinkUpdatedAt: now,
        updatedAt: now,
      }, { merge: true });
      await db.collection('users').doc(adv.uid).collection('data').doc('advisorProfile').set({
        bookingLink: adv.bookingLink,
        ...(adv.firmName ? { firmName: adv.firmName } : {}),
        updatedAt: now,
      }, { merge: true });
      console.log(`  ✅ Saved bookingLink for ${adv.name}: ${adv.bookingLink}`);
    }
  }

  // Step 2: Gather all lead_assignments & master_leads
  const [laSnap, mlSnap] = await Promise.all([
    db.collection('lead_assignments').get(),
    db.collection('master_leads').get(),
  ]);

  const mlMap = {};
  const phoneFreq = {};
  mlSnap.docs.forEach(d => {
    const x = d.data();
    if (!(x.source || '').includes('Demo') && !d.id.startsWith('demo_')) {
      mlMap[d.id] = { id: d.id, ...x };
      const p = parseValidPhone(x.phone || x.phoneNumber || x.mobilePhone);
      if (p) phoneFreq[p.norm] = (phoneFreq[p.norm] || 0) + 1;
    }
  });

  const activeAssignsByMl = {};
  const existingJoeMls = new Set();
  const existingSteveMls = new Set();
  const kosalActiveAssigns = [];

  laSnap.docs.forEach(d => {
    const a = d.data();
    if (a.ownershipStatus === 'released' || !a.masterLeadId) return;
    if (!activeAssignsByMl[a.masterLeadId]) activeAssignsByMl[a.masterLeadId] = [];
    activeAssignsByMl[a.masterLeadId].push({ docId: d.id, ref: d.ref, ...a });

    if (a.ownerUid === 'DfW6bzeWrPfn8JytU8Qfi4BBwl62') existingJoeMls.add(a.masterLeadId);
    if (a.ownerUid === 'oL063u1XCJSptUADche2mfQF1On2') existingSteveMls.add(a.masterLeadId);
    if (a.ownerUid === KOSAL_UID) kosalActiveAssigns.push({ docId: d.id, ref: d.ref, ...a });
  });

  const joeNeeded   = Math.max(0, 25 - existingJoeMls.size);
  const steveNeeded = Math.max(0, 25 - existingSteveMls.size);
  console.log(`\n  Joe existing: ${existingJoeMls.size} (need ${joeNeeded}) | Steve existing: ${existingSteveMls.size} (need ${steveNeeded})`);

  // Filter Kosal-ONLY leads for clean, Action-Ready candidates
  const seenMl = new Set();
  const candidates = [];

  for (const a of kosalActiveAssigns) {
    if (seenMl.has(a.masterLeadId)) continue;
    seenMl.add(a.masterLeadId);

    // Strictly exclusive to Kosal
    const owners = new Set((activeAssignsByMl[a.masterLeadId] || []).map(x => x.ownerUid));
    if (owners.size !== 1 || !owners.has(KOSAL_UID)) continue;

    const m = mlMap[a.masterLeadId];
    if (!m) continue;

    const firstName = (a.firstName || m.firstName || '').trim();
    const lastName  = (a.lastName || m.lastName || '').trim();
    if (!firstName || !lastName || firstName.length < 2 || lastName.length < 2) continue;
    if (/\bcik\b|trustee/i.test(`${firstName} ${lastName}`)) continue;
    const spec = `${a.specialty || m.specialty || ''} ${a.title || m.title || ''}`;
    if (/student|transport|supplier|vendor|equipment/i.test(spec)) continue;

    const rawEmail = (isUsable(a.email) ? toStr(a.email) : isUsable(a.emailAddress) ? toStr(a.emailAddress) : isUsable(m.email) ? toStr(m.email) : isUsable(m.emailAddress) ? toStr(m.emailAddress) : '').toLowerCase();
    if (rawEmail && SAMPLE_FIXTURE_EMAILS.has(rawEmail)) continue;

    let cleanEmail = '';
    if (rawEmail && isNameMatchedEmail(firstName, lastName, rawEmail)) {
      const dom = rawEmail.split('@')[1] || '';
      if (await hasMx(dom)) cleanEmail = rawEmail;
    }

    const rawPhone = isUsable(a.phone) ? toStr(a.phone) : isUsable(a.phoneNumber) ? toStr(a.phoneNumber) : isUsable(m.phone) ? toStr(m.phone) : isUsable(m.phoneNumber) ? toStr(m.phoneNumber) : '';
    const pObj = parseValidPhone(rawPhone);
    const hasUniquePhone = !!(pObj && (phoneFreq[pObj.norm] || 0) <= 1);
    const li = isUsable(a.linkedInUrl) ? toStr(a.linkedInUrl) : isUsable(m.linkedInUrl) ? toStr(m.linkedInUrl) : isUsable(m.linkedin_url) ? toStr(m.linkedin_url) : '';

    // Require either verified email OR unique (non-switchboard) valid US phone
    if (!cleanEmail && !hasUniquePhone) continue;

    candidates.push({
      masterLeadId: a.masterLeadId,
      kosalAssigns: activeAssignsByMl[a.masterLeadId],
      a,
      m,
      firstName,
      lastName,
      email: cleanEmail,
      phone: pObj ? pObj.formatted : '',
      hasUniquePhone,
      li,
      nicheId: a.nicheId || m.nicheId || 'physicians',
      niche: a.niche || m.niche || '',
      fitScore: Number(a.fitScore || m.fitScore || 75),
      timingScore: Number(a.timingScore || m.timingScore || 72),
      priorityScore: Number(a.priorityScore || m.priorityScore || a.fitScore || m.fitScore || 75),
    });
  }

  candidates.sort((x, y) => {
    const xRich = (x.email ? 4 : 0) + (x.hasUniquePhone ? 2 : 0) + (x.li ? 1 : 0);
    const yRich = (y.email ? 4 : 0) + (y.hasUniquePhone ? 2 : 0) + (y.li ? 1 : 0);
    if (yRich !== xRich) return yRich - xRich;
    return y.priorityScore - x.priorityScore;
  });

  console.log(`  Kosal-ONLY Action-Ready clean candidates: ${candidates.length}`);

  const totalNeeded = joeNeeded + steveNeeded;
  if (candidates.length < totalNeeded) {
    throw new Error(`Not enough clean candidates (${candidates.length}) for ${totalNeeded} requested leads.`);
  }

  // Balance niches across Joe and Steve (each gets email+phone lead + ~half dentists + ~half physicians)
  const joeBatch = [];
  const steveBatch = [];
  const pushBalanced = (item) => {
    if (joeBatch.length < joeNeeded && (steveBatch.length >= steveNeeded || joeBatch.length <= steveBatch.length)) {
      joeBatch.push(item);
    } else if (steveBatch.length < steveNeeded) {
      steveBatch.push(item);
    }
  };

  const byNiche = {};
  candidates.forEach(c => {
    if (!byNiche[c.nicheId]) byNiche[c.nicheId] = [];
    byNiche[c.nicheId].push(c);
  });
  const usedIds = new Set();
  for (const c of candidates.filter(x => x.email || x.li)) {
    if (joeBatch.length >= joeNeeded && steveBatch.length >= steveNeeded) break;
    usedIds.add(c.masterLeadId);
    pushBalanced(c);
  }
  const nicheKeys = Object.keys(byNiche).sort((a, b) => byNiche[a].length - byNiche[b].length);
  let progressed = true;
  while (progressed && (joeBatch.length < joeNeeded || steveBatch.length < steveNeeded)) {
    progressed = false;
    for (const nk of nicheKeys) {
      const list = byNiche[nk].filter(c => !usedIds.has(c.masterLeadId));
      if (list.length >= 2 && joeBatch.length < joeNeeded && steveBatch.length < steveNeeded) {
        usedIds.add(list[0].masterLeadId); joeBatch.push(list[0]);
        usedIds.add(list[1].masterLeadId); steveBatch.push(list[1]);
        progressed = true;
      } else if (list.length >= 1) {
        usedIds.add(list[0].masterLeadId);
        pushBalanced(list[0]);
        progressed = true;
      }
      if (joeBatch.length >= joeNeeded && steveBatch.length >= steveNeeded) break;
    }
  }

  const summarize = (arr) => {
    const niches = {};
    let withEmail = 0, withPh = 0, withLi = 0;
    arr.forEach(c => {
      niches[c.nicheId] = (niches[c.nicheId] || 0) + 1;
      if (c.email) withEmail++;
      if (c.phone) withPh++;
      if (c.li) withLi++;
    });
    return { count: arr.length, withEmail, withPhone: withPh, withLinkedIn: withLi, niches };
  };

  console.log('\n  Joe McRae batch:', JSON.stringify(summarize(joeBatch)));
  console.log('  Steve Rice batch:', JSON.stringify(summarize(steveBatch)));

  if (DRY_RUN) {
    console.log('\n  Sample 5 for Joe McRae:');
    joeBatch.slice(0, 5).forEach(c => console.log(`    - ${c.firstName} ${c.lastName} | ${c.nicheId} | email:${c.email || '—'} | ph:${c.phone || '—'} | co:${c.a.company || c.m.company || '—'}`));
    console.log('  Sample 5 for Steve Rice:');
    steveBatch.slice(0, 5).forEach(c => console.log(`    - ${c.firstName} ${c.lastName} | ${c.nicheId} | email:${c.email || '—'} | ph:${c.phone || '—'} | co:${c.a.company || c.m.company || '—'}`));
    console.log('\n  Dry run complete — pass --apply to execute.');
    process.exit(0);
  }

  async function assignBatch(targetAdv, batchList, existingCount) {
    if (!batchList.length) return;
    let batch = db.batch();
    let ops = 0;
    const assignedNiches = new Set();

    const commitIfNeeded = async (force = false) => {
      if (ops >= 350 || (force && ops > 0)) {
        await batch.commit();
        batch = db.batch();
        ops = 0;
      }
    };

    for (const c of batchList) {
      assignedNiches.add(c.nicheId);
      const { a, m } = c;

      for (const oldA of c.kosalAssigns) {
        batch.update(oldA.ref, {
          ownershipStatus: 'released',
          releasedAt: now,
          releasedReason: `reassigned_to_${targetAdv.uid}`,
          updatedAt: now,
        });
        ops++;
      }

      const newAssignId = `route_${c.masterLeadId}_${targetAdv.uid}`.slice(0, 100);
      batch.set(db.collection('lead_assignments').doc(newAssignId), {
        masterLeadId: c.masterLeadId,
        ownerUid: targetAdv.uid,
        advisorUid: targetAdv.uid,
        ownerFirmName: targetAdv.firmName,
        ownerEmail: targetAdv.email,
        firstName: c.firstName,
        lastName: c.lastName,
        title: a.title || m.title || '',
        company: a.company || m.company || m.firmName || '',
        city: a.city || m.city || '',
        state: a.state || m.state || '',
        niche: c.niche || c.nicheId,
        nicheId: c.nicheId,
        email: c.email || '',
        emailAddress: c.email || '',
        phone: c.phone || '',
        linkedInUrl: c.li || '',
        fitScore: c.fitScore,
        timingScore: c.timingScore,
        priorityScore: c.priorityScore,
        reasonCodes: a.reasonCodes || m.reasonCodes || [],
        signals: a.signals || m.signals || {},
        source: a.source || m.source || 'AUM Engine',
        estimatedAUM: a.estimatedAUM || m.estimatedAUM || a.assets || m.assets || '',
        assets: a.assets || m.assets || a.estimatedAUM || m.estimatedAUM || '',
        homeValue: a.homeValue || m.homeValue || 0,
        propertyAddress: a.propertyAddress || m.propertyAddress || '',
        npiNumber: a.npiNumber || m.npiNumber || '',
        credential: a.credential || m.credential || '',
        specialty: a.specialty || m.specialty || '',
        enriched: true,
        status: 'New',
        advisorStatus: 'New',
        ownershipStatus: 'active',
        assignedAt: now,
        routingScore: 90,
        routingReason: 'Wave 1 Action-Ready batch — exclusive from operator pool',
        slaDeadline: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        createdAt: now,
        updatedAt: now,
      });
      ops++;

      batch.update(db.collection('master_leads').doc(c.masterLeadId), {
        ownershipStatus: 'assigned',
        currentOwnerUid: targetAdv.uid,
        currentOwnerFirm: targetAdv.firmName,
        currentOwnerSince: now,
        updatedAt: now,
      });
      ops++;

      await commitIfNeeded(false);
    }

    await commitIfNeeded(true);

    const newTotal = existingCount + batchList.length;
    await db.collection('advisor_pool').doc(targetAdv.uid).set({
      firmName: targetAdv.firmName,
      nicheIds: Array.from(assignedNiches),
      activeLeadCap: Math.max(25, newTotal),
      currentLeadCount: newTotal,
      eligibleForRouting: true,
      updatedAt: now,
    }, { merge: true });

    console.log(`  ✅ Assigned ${batchList.length} Action-Ready leads to ${targetAdv.name} (total now: ${newTotal})`);
  }

  await assignBatch(WAVE1_BOOKING[1], joeBatch, existingJoeMls.size);
  await assignBatch(WAVE1_BOOKING[2], steveBatch, existingSteveMls.size);

  const kosalRemainingSnap = await db.collection('lead_assignments')
    .where('ownerUid', '==', KOSAL_UID)
    .where('ownershipStatus', 'in', ['active', 'pending'])
    .get();
  await db.collection('advisor_pool').doc(KOSAL_UID).set({
    currentLeadCount: kosalRemainingSnap.size,
    updatedAt: now,
  }, { merge: true });
  console.log(`  ✅ Updated Kosal operator pool count: ${kosalRemainingSnap.size}`);

  process.exit(0);
}

main().catch(err => {
  console.error('❌ Failed:', err);
  process.exit(1);
});
