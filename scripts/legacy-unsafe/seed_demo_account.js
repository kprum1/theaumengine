'use strict';
/**
 * seed_demo_account.js
 * Provisions demo@theaumengine.com (password: demo2026, role: advisor)
 * and seeds 100 complete, realistic demo leads across all 14 niches
 * covering every funnel stage (Researched, Verified, Engaged, Booked).
 *
 * Idempotent: uses deterministic IDs (demo_lead_001 .. demo_lead_100) so re-running
 * refreshes the 100 demo records cleanly without creating duplicates.
 */

const path = require('path');
const admin = require('firebase-admin');

const serviceAccount = require(path.join(__dirname, 'serviceAccountKey.json'));
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });

const db   = admin.firestore();
const auth = admin.auth();

const DEMO_EMAIL = 'demo@theaumengine.com';
const DEMO_PASS  = 'demo2026';
const DEMO_NAME  = 'Alex Morgan (Demo Advisor)';

const NICHES = [
  { id: 'aircraft-owners',         name: 'Aircraft Owners',         titles: ['Cirrus SR22 Owner & Tech Founder', 'Cessna Citation Partner', 'Beechcraft Baron Owner'], assets: '$4M–$9M',   reason: 'FAA N-number renewal + aviation hull & estate coordination' },
  { id: 'yacht-owners',            name: 'Yacht Owners',            titles: ['USCG Documented Vessel Owner', '48ft Viking Sportfish Owner', 'Marine Holdings Principal'], assets: '$5M–$12M',  reason: 'USCG vessel registration + multi-state asset protection' },
  { id: 'business-owners',         name: 'Business Owners',         titles: ['Founder & CEO, Precision Mfg', 'Managing Owner, Logistics Co', 'President, Regional Distribution'], assets: '$6M–$18M',  reason: '12–24 month pre-sale tax & liquidity planning window' },
  { id: 'charity-board-members',   name: 'Charity Boards',          titles: ['Board Treasurer, Community Foundation', 'Trustee, Regional Health System', 'Endowment Committee Chair'], assets: '$3M–$8M',   reason: 'IRS 990 board leadership + donor-advised fund optimization' },
  { id: 'inheritance',             name: 'Inheritance Recipients',  titles: ['Estate Beneficiary & Architect', 'Trust Recipient & Consultant', 'Family Real Estate Heir'], assets: '$1.5M–$4M', reason: 'Recent probate distribution — step-up basis & portfolio design' },
  { id: 'physicians',              name: 'Physicians & Surgeons',   titles: ['Orthopedic Surgeon & Partner', 'Cardiology Practice Owner', 'Anesthesiology Group Partner'], assets: '$2.5M–$7M', reason: 'High W-2/K-1 income + practice buy-out & cash balance plan' },
  { id: 'henrys',                  name: 'HENRYs',                  titles: ['VP Engineering, Cloud SaaS', 'Senior Product Director', 'Principal Quantitative Analyst'], assets: '$800K–$2.2M', reason: 'RSU vesting schedule + AMT/tax drag without unified plan' },
  { id: 'ai-displaced-executives', name: 'AI-Displaced Executives', titles: ['Former VP Global Operations', 'Former SVP Enterprise Strategy', 'Former Head of Data Science'], assets: '$3.5M–$7M', reason: 'Executive severance/pension election + rollover timing' },
  { id: 'law-partners',            name: 'Law Partners',            titles: ['Equity Partner, Corporate M&A', 'Senior Litigation Partner', 'Managing Partner, IP Practice'], assets: '$3M–$9M',   reason: 'K-1 quarterly tax smoothing + capital account planning' },
  { id: 'c-suite-executives',      name: 'C-Suite Executives',      titles: ['Chief Financial Officer', 'Chief Operating Officer', 'EVP Commercial Banking'], assets: '$5M–$15M',  reason: 'Deferred comp election + concentrated company stock' },
  { id: 'dentists',                name: 'Dentists & Specialists',  titles: ['Endodontics Practice Owner', 'Multi-Location Dental Founder', 'Oral Surgery Group Partner'], assets: '$2M–$6M',   reason: 'DSO partial sale / practice transition & retirement funding' },
  { id: 'high-earning-tradesman',  name: 'High Earning Tradesman',  titles: ['Owner, Commercial HVAC Group', 'Founder, Industrial Electrical', 'President, Mechanical Contracting'], assets: '$2.5M–$8M', reason: 'Strong operating cash flow + key-person & exit readiness' },
  { id: 're-developers',           name: 'Real Estate Developers',  titles: ['Managing Principal, Multifamily', 'Commercial Land Developer', 'Industrial Park Partner'], assets: '$6M–$20M',  reason: '1031 exchange deadline + concentrated real estate equity' },
  { id: 'pro-athletes',            name: 'Pro Athletes',            titles: ['Veteran Pro Golfer / Coach', 'Former NFL Linebacker & Entrepreneur', 'MLB Front Office & Former Player'], assets: '$3M–$10M',  reason: 'Post-career income bridge + endorsement & tax structuring' },
];

const FIRST_NAMES = [
  'Maya', 'Daniel', 'Claire', 'Arthur', 'Rachel', 'Marcus', 'Elena', 'grant', 'Sophia', 'Lucas',
  'Hannah', 'Victor', 'Nadia', 'Trevor', 'Lauren', 'Owen', 'Camille', 'Derek', 'Tessa', 'Julian',
  'Brooke', 'Carter', 'Valerie', 'Adrian', 'Natalie', 'Colin', 'Simone', 'Graham', 'Paige', 'eric',
  'Lydia', 'Blake', 'Audrey', 'Warren', 'Monica', 'Seth', 'Vanessa', 'Malcolm', 'Gina', 'Reed',
];
const LAST_NAMES = [
  'Lin', 'Brooks', 'Bennett', 'Vance', 'Park', 'Sterling', 'Mercer', 'Callahan', 'Hayes', 'Donovan',
  'Keller', 'Whitaker', 'Sato', 'Reyes', 'Fletcher', 'Pruitt', 'Barton', 'Galloway', 'Snyder', 'Cruz',
  'Holloway', 'McAllister', 'Delgado', 'Porter', 'Walsh', 'henderson', 'Kim', 'Novak', 'Sinclair', 'Bauer',
];
const CITIES = [
  ['Austin', 'TX'], ['Denver', 'CO'], ['Scottsdale', 'AZ'], ['Minneapolis', 'MN'],
  ['Chicago', 'IL'], ['Overland Park', 'KS'], ['Nashville', 'TN'], ['Charlotte', 'NC'],
  ['Tampa', 'FL'], ['Dallas', 'TX'], ['Seattle', 'WA'], ['San Diego', 'CA'],
];

function cap(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

async function main() {
  // 1. Create or update demo@theaumengine.com
  let user;
  try {
    user = await auth.getUserByEmail(DEMO_EMAIL);
    await auth.updateUser(user.uid, { password: DEMO_PASS, displayName: DEMO_NAME, emailVerified: true });
    console.log(`Updated Auth user ${DEMO_EMAIL} (UID: ${user.uid})`);
  } catch (e) {
    if (e.code === 'auth/user-not-found') {
      user = await auth.createUser({ email: DEMO_EMAIL, password: DEMO_PASS, displayName: DEMO_NAME, emailVerified: true });
      console.log(`Created Auth user ${DEMO_EMAIL} (UID: ${user.uid})`);
    } else {
      throw e;
    }
  }
  const uid = user.uid;
  await auth.setCustomUserClaims(uid, { role: 'advisor', operator: false, masterAdmin: false });

  const nowIso = new Date().toISOString();

  await db.collection('users').doc(uid).set({
    uid, email: DEMO_EMAIL, displayName: DEMO_NAME, role: 'advisor', status: 'active', updatedAt: nowIso,
  }, { merge: true });

  await db.collection('advisor_pool').doc(uid).set({
    uid,
    email: DEMO_EMAIL,
    displayName: DEMO_NAME,
    firmName: 'Founding Advisor Demo Practice',
    role: 'advisor',
    status: 'active',
    eligibleForRouting: true,
    activeLeadCap: 250,
    currentLeadCount: 100,
    nicheIds: NICHES.map(n => n.id),
    updatedAt: nowIso,
  }, { merge: true });

  await db.collection('advisor_settings').doc(uid).set({
    bookingLink: 'https://cal.com/theaumengine/pilot-intro',
    updatedAt: nowIso,
  }, { merge: true });

  await db.collection('users').doc(uid).collection('data').doc('advisorProfile').set({
    displayName: DEMO_NAME,
    email: DEMO_EMAIL,
    firmName: 'Founding Advisor Demo Practice',
    bookingLink: 'https://cal.com/theaumengine/pilot-intro',
    role: 'advisor',
    updatedAt: nowIso,
  }, { merge: true });

  // 2. Seed 100 complete demo leads across all 14 niches & funnel stages
  const batchSize = 400;
  let batch = db.batch();
  let ops = 0;

  for (let i = 1; i <= 100; i++) {
    const pad = String(i).padStart(3, '0');
    const leadId = `demo_lead_${pad}`;
    const niche = NICHES[(i - 1) % NICHES.length];
    const firstName = cap(FIRST_NAMES[(i - 1) % FIRST_NAMES.length]);
    const lastName  = cap(LAST_NAMES[(i * 3 - 1) % LAST_NAMES.length]);
    const [city, state] = CITIES[(i - 1) % CITIES.length];
    const title = niche.titles[i % niche.titles.length];
    const slug = `${firstName.toLowerCase()}.${lastName.toLowerCase()}.${pad}`;

    // Funnel distribution across 100 leads:
    // 1-10: Booked (Confirmed Meeting)
    // 11-20: Meeting Requested (Engaged)
    // 21-30: Engaged (Engaged)
    // 31-50: Contacted (Verified Contact)
    // 51-95: New (Verified Contact)
    // 96-100: New with missing contact info (Researched Prospect)
    let status = 'New';
    let nextEvent = 'Ready for initial outreach';
    let relationship = 'None — cold';
    if (i <= 10) {
      status = 'Booked';
      const day = 4 + (i % 12);
      const hr24 = 9 + (i % 6);
      const hr12 = hr24 > 12 ? hr24 - 12 : hr24;
      const ampm = hr24 >= 12 ? 'PM' : 'AM';
      nextEvent = `Intro strategy call confirmed: Dec ${day}, 2026 at ${hr12}:00 ${ampm}`;
      relationship = 'Warm — meeting booked';
    } else if (i <= 20) {
      status = 'Meeting Requested';
      nextEvent = `Requested 20-min review — awaiting calendar pick`;
      relationship = 'Warm — positive reply';
    } else if (i <= 30) {
      status = 'Engaged';
      nextEvent = `Replied asking about ${niche.name.toLowerCase()} tax & liquidity strategy`;
      relationship = 'Engaged — active thread';
    } else if (i <= 50) {
      status = 'Contacted';
      nextEvent = `Initial personalized email sent — follow-up #1 due`;
      relationship = 'Outreach sent';
    }

    const isResearchedOnly = i > 95;
    const email = isResearchedOnly ? '' : `${slug}@example.com`;
    const phone = isResearchedOnly ? '' : `+1 555-01${String((i % 90) + 10)}`;
    const linkedin = isResearchedOnly ? '' : `https://www.linkedin.com/in/${slug}`;

    const fitScore = 80 + (i % 19);
    const timingScore = 76 + ((i * 3) % 22);
    const priorityScore = Math.round((fitScore + timingScore) / 2);

    const leadDoc = {
      firstName,
      lastName,
      fullName: `${firstName} ${lastName}`,
      title,
      company: `${lastName} Advisory Demo Holdings`,
      city,
      state,
      niche: niche.name,
      nicheId: niche.id,
      email,
      phone,
      linkedInUrl: linkedin,
      fitScore,
      timingScore,
      priorityScore,
      status,
      assignedRep: DEMO_NAME,
      source: i % 3 === 0 ? 'Referral Intro Map' : 'Verified Trigger Pipeline',
      enrichmentStatus: isResearchedOnly ? 'pending' : 'enriched',
      enrichmentSources: isResearchedOnly ? [] : ['public-registry', 'pdl', 'zerobounce'],
      reasonCodes: [
        niche.reason,
        `${city}, ${state} market — verified household fit`,
        `Estimated investable assets: ${niche.assets}`,
      ],
      signals: {
        estimatedAssets: niche.assets,
        ageRange: `${38 + (i % 22)}–${44 + (i % 22)}`,
        relationship,
        nextEvent,
      },
      emailDraft: `Hi ${firstName},\n\nI work specifically with ${niche.name.toLowerCase()} in ${city} around ${niche.reason.toLowerCase()}.\n\nWould you be open to a brief 20-minute introductory call? You can pick a time here: https://cal.com/theaumengine/pilot-intro\n\nBest,\nAlex Morgan`,
      activityLog: [
        { type: 'Verified Signal', date: '2026-11-28', note: `${niche.reason} (${city}, ${state})` },
        ...(status !== 'New' ? [{ type: 'Outreach Sent', date: '2026-11-29', note: 'Personalized intro email approved & logged' }] : []),
        ...(['Engaged','Meeting Requested','Booked'].includes(status) ? [{ type: 'Reply Received', date: '2026-11-30', note: 'Expressed interest in reviewing planning options' }] : []),
      ],
      enrolled: '2026-11-28',
      ingestedAt: nowIso,
      isDemoSeed: true,
    };

    const assignId = `demo_assign_${pad}`;
    const assignDoc = {
      masterLeadId: leadId,
      ownerUid: uid,
      ownershipStatus: 'active',
      status,
      priorityScore,
      assignedAt: nowIso,
      isDemoSeed: true,
    };

    batch.set(db.collection('master_leads').doc(leadId), leadDoc, { merge: true });
    batch.set(db.collection('lead_assignments').doc(assignId), assignDoc, { merge: true });
    ops += 2;

    if (ops >= batchSize) {
      await batch.commit();
      batch = db.batch();
      ops = 0;
    }
  }

  if (ops > 0) await batch.commit();

  console.log(`✅ Seeded 100 complete demo leads across all 14 niches for ${DEMO_EMAIL} (UID: ${uid})`);
  process.exit(0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
