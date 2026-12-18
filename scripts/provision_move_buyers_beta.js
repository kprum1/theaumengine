#!/usr/bin/env node
'use strict';

/**
 * Click Contacts (Click Lab) — Provision Live Move Buyers + Cove Lending 30-Day Beta Showcase
 * Provisions:
 *   - movebuyers@clickcontacts.com (Move Buyers & Cove Lending — Click Lab Beta, Plymouth MN)
 *   - 10 mainstream Twin Cities ($315K-$645K) Move Buyers inbound/Pond/re-list properties
 *   - Pre-hydrated Set/Met appointments, 2 default Lead Ponds, DialStack + Nooks call logs,
 *     realistic 2-way SMS threads, and a chained Acquisition -> Cove Lending 70% ARV Bridge ->
 *     Back-End MLS Re-List deal chain.
 *
 * Strictly isolated from theaumengine.web.app (eligibleForRouting: false, vertical: 'real_estate').
 */

const path = require('path');

const HELP = process.argv.includes('--help') || process.argv.includes('-h');
const DRY_RUN = !process.argv.includes('--apply');
const EMAIL = 'movebuyers@clickcontacts.com';
const DISPLAY_NAME = 'Meghan & Asad — Move Buyers Beta';
const FIRM_NAME = 'Move Buyers & Cove Lending (Click Lab)';
const BOOKING_LINK = 'https://outlook.office365.com/owa/calendar/MoveBuyers@clickcompanies.com/bookings/';
const PASSWORD = (process.env.CC_SEAT_PASSWORD || '').trim();

function fsContactIdFor(masterLeadId) {
  return `fs_cc_seat_movebuyers_${masterLeadId}`;
}

function assignmentIdFor(masterLeadId) {
  return `cc_seat_movebuyers_${masterLeadId}`;
}

function buildMoveBuyersLeads(nowMs = Date.now()) {
  const minsAgoIso = (m) => new Date(nowMs - m * 60_000).toISOString();
  const hoursAgoIso = (h) => new Date(nowMs - h * 3600_000).toISOString();
  const daysAgoIso = (d) => new Date(nowMs - d * 86400_000).toISOString();

  return [
    {
      id: 'mb_beta_lead_01',
      firstName: 'Derek',
      lastName: 'Sorenson',
      fullName: 'Derek Sorenson',
      phone: '+17635550194',
      email: 'derek.sorenson@example.com',
      propertyAddress: '4120 Garland Ln N',
      city: 'Plymouth',
      state: 'MN',
      zip: '55446',
      county: 'Hennepin',
      propertyPid: 'HE-2811822-01',
      homeValue: 415000,
      arvUsd: 435000,
      rehabEstUsd: 48000,
      sqft: 2140,
      beds: 4,
      baths: 2.5,
      buildYear: 1979,
      lotAcres: 0.28,
      annualTax: 4620,
      yearsOwned: 19,
      lat: 45.0312,
      lng: -93.4924,
      source: 'MOVE_BUYERS_WEB',
      dncScrubbedAt: daysAgoIso(2),
      dncScrubProvider: 'first_party_opt_in',
      smsOptIn: true,
      leadReceivedAt: daysAgoIso(14),
      pondId: null,
      nicheId: 're-inherited-cash',
      niche: 'Inherited & As-Is Cash Offers',
      status: 'Active Re-List',
      dealLeg: 'RELIST_LISTING',
      programType: 'MOVE_BUYERS_MLS_RELIST',
      coveStatus: 'FUNDED_70_ARV',
      coveLoanAmountUsd: 304500,
      isaName: 'Samira Patel (ISA)',
      agentName: 'Meghan Lindahl-Ops (Acquisitions)',
      coveLoName: 'Kristi Johnson (Cove Lending)',
      notes: '[MOVE_BUYERS_WEB Re-Inquiry]: Inherited Plymouth split-level, roof + kitchen dated. Accepted $256,500 Move Buyers cash offer (70% × $435K ARV − $48K rehab); Cove Lending 70% ARV rehab loan ($304,500) funded; rehab complete -> now active MLS Re-List at $435K!',
    },
    {
      id: 'mb_beta_lead_02',
      firstName: 'Kayla',
      lastName: 'Hendrickson',
      fullName: 'Kayla Hendrickson',
      phone: '+16125550148',
      email: 'kayla.h@example.com',
      propertyAddress: '13420 82nd Ave N',
      city: 'Maple Grove',
      state: 'MN',
      zip: '55369',
      county: 'Hennepin',
      propertyPid: 'HE-1411922-02',
      homeValue: 485000,
      arvUsd: 520000,
      rehabEstUsd: 25000,
      sqft: 2480,
      beds: 4,
      baths: 3,
      buildYear: 1996,
      lotAcres: 0.24,
      annualTax: 5480,
      yearsOwned: 11,
      lat: 45.1038,
      lng: -93.4511,
      source: 'MOVE_BUYERS_WEB',
      dncScrubbedAt: minsAgoIso(3),
      dncScrubProvider: 'first_party_opt_in',
      smsOptIn: true,
      isReinquiry: true,
      leadReceivedMinutesAgo: 3,
      leadReceivedAt: minsAgoIso(3),
      pondId: 'pond_move_buyers_inbound',
      nicheId: 're-cash-offer',
      niche: 'Move Buyers As-Is Cash vs. Retail',
      status: 'New',
      isaName: 'Unclaimed (Speed-to-Lead <5m)',
      notes: '[MOVE_BUYERS_WEB Inbound Inquiry]: Relocating to Denver next month — submitted As-Is Cash Offer vs. Retail Listing form on movebuyers.com.',
    },
    {
      id: 'mb_beta_lead_03',
      firstName: 'Trevor',
      lastName: 'Kowalski',
      fullName: 'Trevor Kowalski',
      phone: '+17635550162',
      email: 'trevor.kowalski@example.com',
      propertyAddress: '11240 Jefferson St NE',
      city: 'Blaine',
      state: 'MN',
      zip: '55434',
      county: 'Anoka',
      propertyPid: 'AN-083123-03',
      homeValue: 345000,
      arvUsd: 395000,
      rehabEstUsd: 38000,
      sqft: 1860,
      beds: 3,
      baths: 2,
      buildYear: 1984,
      lotAcres: 0.26,
      annualTax: 3790,
      yearsOwned: 16,
      lat: 45.1742,
      lng: -93.2491,
      source: 'META_LEAD_ADS',
      dncScrubbedAt: hoursAgoIso(4),
      dncScrubProvider: 'ezverify',
      smsOptIn: true,
      leadReceivedAt: hoursAgoIso(4),
      pondId: null,
      nicheId: 're-cash-offer',
      niche: 'Move Buyers As-Is Cash vs. Retail',
      status: 'Appointment Set',
      isaName: 'Samira Patel (ISA)',
      agentName: 'Meghan Lindahl-Ops (Acquisitions)',
      coveLoName: 'Kristi Johnson (Cove Lending)',
      notes: 'ISA Samira qualified on DialStack (3m 40s): Basement water mitigation needed, seller wants side-by-side Move Buyers 14-day cash offer vs KC Team retail listing net-sheet tomorrow at 10:00 AM CT.',
    },
    {
      id: 'mb_beta_lead_04',
      firstName: 'Brianna',
      lastName: 'Olsen',
      fullName: 'Brianna Olsen',
      phone: '+19525550183',
      email: 'brianna.olsen@example.com',
      propertyAddress: '3815 Kipling Ave',
      city: 'St. Louis Park',
      state: 'MN',
      zip: '55416',
      county: 'Hennepin',
      propertyPid: 'HE-0702824-04',
      homeValue: 540000,
      arvUsd: 625000,
      rehabEstUsd: 55000,
      sqft: 2290,
      beds: 4,
      baths: 2.5,
      buildYear: 1954,
      lotAcres: 0.21,
      annualTax: 6320,
      yearsOwned: 22,
      lat: 44.9351,
      lng: -93.3372,
      source: 'MOVE_BUYERS_WEB',
      dncScrubbedAt: hoursAgoIso(28),
      dncScrubProvider: 'first_party_opt_in',
      smsOptIn: true,
      leadReceivedAt: hoursAgoIso(28),
      pondId: null,
      nicheId: 're-cash-offer',
      niche: 'Move Buyers As-Is Cash vs. Retail',
      status: 'Appointment Met',
      dealLeg: 'ACQUISITION',
      programType: 'MOVE_BUYERS_CASH',
      coveStatus: 'FUNDED_70_ARV',
      coveLoanAmountUsd: 437500,
      isaName: 'Samira Patel (ISA)',
      agentName: 'Kerby Skurat',
      coveLoName: 'Kristi Johnson (Cove Lending)',
      notes: 'Walkthrough MET & $382,500 Move Buyers Cash Acquisition CLOSED in Click Transactions (70% × $625K ARV − $55K rehab; Cove Lending 70% ARV bridge $437,500 funded). Eligible for KC Team MLS Re-List (Leg 2).',
    },
    {
      id: 'mb_beta_lead_05',
      firstName: 'Marcus',
      lastName: 'Vang',
      fullName: 'Marcus Vang — Northstar Rehabs LLC',
      phone: '+16515550139',
      email: 'marcus@northstarrehabs.example.com',
      propertyAddress: '6920 Humboldt Ave S',
      city: 'Richfield',
      state: 'MN',
      zip: '55423',
      county: 'Hennepin',
      propertyPid: 'HE-2802824-05',
      homeValue: 330000,
      arvUsd: 460000,
      rehabEstUsd: 62000,
      sqft: 1740,
      beds: 3,
      baths: 2,
      buildYear: 1956,
      lotAcres: 0.19,
      annualTax: 3980,
      yearsOwned: 1,
      lat: 44.8774,
      lng: -93.2981,
      source: 'COVE_LENDING_WEB',
      dncScrubbedAt: hoursAgoIso(8),
      dncScrubProvider: 'first_party_opt_in',
      smsOptIn: true,
      leadReceivedAt: hoursAgoIso(8),
      pondId: null,
      nicheId: 're-investors',
      niche: 'Cove Lending 70% ARV Fix & Flip',
      status: 'Appointment Met',
      dealLeg: 'COVE_BRIDGE',
      programType: 'COVE_FIX_FLIP',
      dealSide: 'Investor Loan',
      coveStatus: 'PENDING_LO',
      coveLoanAmountUsd: 322000,
      isaName: 'Samira Patel (ISA)',
      agentName: 'Meghan Lindahl-Ops (Acquisitions)',
      coveLoName: 'Kristi Johnson (Cove Lending)',
      notes: '[COVE_LENDING_WEB]: Alliance investor acquiring Richfield rambler — financing request submitted ($322K max 70% of $460K ARV, pending LO underwriting by Kristi Johnson) + back-end MLS Re-List alignment.',
    },
    {
      id: 'mb_beta_lead_06',
      firstName: 'Janet',
      lastName: 'Carlson',
      fullName: 'Janet Carlson',
      phone: '+17635550127',
      email: 'janet.carlson@example.com',
      propertyAddress: '10635 Foley Blvd NW',
      city: 'Coon Rapids',
      state: 'MN',
      zip: '55448',
      county: 'Anoka',
      propertyPid: 'AN-143124-06',
      homeValue: 315000,
      arvUsd: 355000,
      rehabEstUsd: 28000,
      sqft: 1690,
      beds: 3,
      baths: 2,
      buildYear: 1977,
      lotAcres: 0.25,
      annualTax: 3420,
      yearsOwned: 26,
      lat: 45.1631,
      lng: -93.2874,
      source: 'FUB_IMPORT',
      dncScrubbedAt: daysAgoIso(2),
      dncScrubProvider: 'batchdata',
      smsOptIn: false,
      leadReceivedAt: daysAgoIso(2),
      pondId: 'pond_fub_migrated',
      nicheId: 're-pond-reactivation',
      niche: 'FUB Pond Reactivation',
      status: 'New',
      notes: '[FUB_IMPORT Pond]: 2024 Guaranteed Offer inquiry migrated from Follow Up Boss Pond — never met, high equity, prime for ISA DialStack reactivation.',
    },
    {
      id: 'mb_beta_lead_07',
      firstName: 'Paul',
      lastName: 'Lindstrom',
      fullName: 'Paul Lindstrom',
      phone: '+17635550171',
      email: 'paul.lindstrom@example.com',
      propertyAddress: '2410 Winnetka Ave N',
      city: 'Golden Valley',
      state: 'MN',
      zip: '55427',
      county: 'Hennepin',
      propertyPid: 'HE-1802924-07',
      homeValue: 445000,
      arvUsd: 510000,
      rehabEstUsd: 40000,
      sqft: 2110,
      beds: 4,
      baths: 2,
      buildYear: 1963,
      lotAcres: 0.27,
      annualTax: 5120,
      yearsOwned: 18,
      lat: 45.0044,
      lng: -93.3792,
      source: 'ZILLOW_TECH_CONNECT',
      dncScrubbedAt: minsAgoIso(18),
      dncScrubProvider: 'first_party_opt_in',
      smsOptIn: true,
      leadReceivedMinutesAgo: 18,
      leadReceivedAt: minsAgoIso(18),
      pondId: 'pond_move_buyers_inbound',
      nicheId: 're-cash-offer',
      niche: 'Buy-Before-You-Sell / Cash Offer',
      status: 'New',
      notes: '[PORTAL_INQUIRY]: Wants to buy townhome in Plymouth first without home-sale contingency — candidate for Move Buyers bridge + Cove financing.',
    },
    {
      id: 'mb_beta_lead_08',
      firstName: 'Sandra',
      lastName: 'Maki',
      fullName: 'Sandra Maki',
      phone: '+19525550154',
      email: 'sandra.maki@example.com',
      propertyAddress: '312 12th Ave N',
      city: 'Hopkins',
      state: 'MN',
      zip: '55343',
      county: 'Hennepin',
      propertyPid: 'HE-2411722-08',
      homeValue: 375000,
      arvUsd: 425000,
      rehabEstUsd: 32000,
      sqft: 1820,
      beds: 3,
      baths: 2,
      buildYear: 1961,
      lotAcres: 0.20,
      annualTax: 4290,
      yearsOwned: 15,
      lat: 44.9295,
      lng: -93.4182,
      source: 'EMAIL_PARSER',
      dncScrubbedAt: hoursAgoIso(5),
      dncScrubProvider: 'ezverify',
      smsOptIn: true,
      leadReceivedAt: hoursAgoIso(5),
      pondId: null,
      nicheId: 're-direct-mail',
      niche: 'Direct Mail QR / Email Parser',
      status: 'Engaged',
      isaName: 'Samira Patel (ISA)',
      notes: '[EMAIL_PARSED offers@movebuyers.com]: Replied to SMS asking if Move Buyers covers closing costs and lets her leave unwanted garage items.',
    },
    {
      id: 'mb_beta_lead_09',
      firstName: 'Gregory',
      lastName: 'Halverson',
      fullName: 'Gregory Halverson Revocable Trust',
      phone: '+17635550189',
      email: 'ghalverson@example.com',
      propertyAddress: '15810 45th Ave N',
      city: 'Plymouth',
      state: 'MN',
      zip: '55446',
      county: 'Hennepin',
      propertyPid: 'HE-1611822-09',
      homeValue: 645000,
      arvUsd: 675000,
      rehabEstUsd: 15000,
      sqft: 3120,
      beds: 4,
      baths: 3.5,
      buildYear: 2001,
      lotAcres: 0.34,
      annualTax: 7340,
      yearsOwned: 21,
      lat: 45.0378,
      lng: -93.4810,
      source: 'MOVE_BUYERS_WEB',
      dncScrubbedAt: hoursAgoIso(6),
      dncScrubProvider: 'batchdata',
      smsOptIn: false,
      leadReceivedAt: hoursAgoIso(6),
      pondId: null,
      nicheId: 're-ripple-neighbor',
      niche: '0.75-Mi Ripple Neighbor (Plymouth)',
      status: 'Contacted',
      isaName: 'Samira Patel (ISA)',
      notes: '0.42 mi from Derek Sorenson Plymouth Re-List — called via Nooks parallel blitz, requested 1-page 3-option Equity & Net-Proceeds Report.',
    },
    {
      id: 'mb_beta_lead_10',
      firstName: 'Denise',
      lastName: 'Schultz',
      fullName: 'Denise Schultz',
      phone: '+16515550116',
      email: 'denise.schultz@example.com',
      propertyAddress: '2195 County Rd D E',
      city: 'Maplewood',
      state: 'MN',
      zip: '55109',
      county: 'Ramsey',
      propertyPid: 'RA-032922-10',
      homeValue: 325000,
      arvUsd: 380000,
      rehabEstUsd: 35000,
      sqft: 1640,
      beds: 3,
      baths: 1.75,
      buildYear: 1968,
      lotAcres: 0.23,
      annualTax: 3680,
      yearsOwned: 24,
      lat: 45.0352,
      lng: -93.0085,
      source: 'FUB_IMPORT',
      dncScrubbedAt: daysAgoIso(3),
      dncScrubProvider: 'batchdata',
      smsOptIn: false,
      leadReceivedAt: daysAgoIso(3),
      pondId: null,
      nicheId: 're-inherited-cash',
      niche: 'Inherited & As-Is Cash Offers',
      status: 'No-Show',
      isaName: 'Samira Patel (ISA)',
      agentName: 'Meghan Lindahl-Ops (Acquisitions)',
      notes: 'Missed Tuesday walkthrough due to snow — queued in ISA Reschedule Smart List.',
    },
  ];
}

// ── America/Chicago time helpers (seed data must read like a real working day, never midnight appointments or 10 PM texts) ──
function chicagoParts(ms) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const o = {};
  for (const part of f.formatToParts(new Date(ms))) o[part.type] = Number(part.value);
  return o;
}
function chicagoHour(ms) { return chicagoParts(ms).hour; }
// ISO instant for HH:MM America/Chicago on the Chicago calendar day (dayOffset from today)
function chicagoDayAtIso(nowMs, dayOffset, hour, minute = 0) {
  const base = chicagoParts(nowMs + dayOffset * 86400_000);
  const guess = Date.UTC(base.year, base.month - 1, base.day, hour, minute);
  const at = chicagoParts(guess);
  const local = Date.UTC(at.year, at.month - 1, at.day, at.hour, at.minute);
  return new Date(guess - (local - guess)).toISOString();
}
// ISO instant for HH:MM Chicago time on the Nth previous business day (Mon-Fri), so seeded past meetings never land on a weekend
function chicagoBusinessDayAtIso(nowMs, businessDaysBack, hour, minute = 0) {
  let offset = 0;
  let counted = 0;
  while (counted < businessDaysBack) {
    offset -= 1;
    const pt = chicagoParts(nowMs + offset * 86400_000);
    const dow = new Date(Date.UTC(pt.year, pt.month - 1, pt.day)).getUTCDay();
    if (dow !== 0 && dow !== 6) counted += 1;
  }
  return chicagoDayAtIso(nowMs, offset, hour, minute);
}
// Shift an instant backwards until it falls inside the TCPA calling/texting window (9:00 AM–7:59 PM CT)
function tcpaSafeMs(ms) {
  let t = ms;
  for (let i = 0; i < 24 && (chicagoHour(t) < 9 || chicagoHour(t) >= 20); i++) t -= 3600_000;
  return t;
}

function buildMoveBuyersClickAnalytics(nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();
  const minsAgoIso = (m) => new Date(nowMs - m * 60_000).toISOString();
  const hoursAgoIso = (h) => new Date(nowMs - h * 3600_000).toISOString();
  const tomorrow10AmCt = chicagoDayAtIso(nowMs, 1, 10, 0); // 10:00 AM America/Chicago tomorrow (DST-aware)
  const safeHoursAgoIso = (h) => new Date(tcpaSafeMs(nowMs - h * 3600_000)).toISOString();
  const safeMs = (h) => tcpaSafeMs(nowMs - h * 3600_000);

  return {
    bookingLink: BOOKING_LINK,
    clickCompanyId: 'cc_acct_move_buyers_cove_01',
    winTheDayConfig: {
      dailyTargetPts: 100,
      weights: {
        dial: 2,
        connect90s: 8,
        set: 25,
        verifiedMet: 35,
        contractOrCove: 50,
      },
    },
    actionPlans: [
      {
        id: 'ap_speed_to_lead',
        name: 'Move Buyers <5m Speed-to-Lead Blitz',
        description: 'Instant 10DLC SMS + ISA DialStack call within 5m + Day 1/2/4 Cash-vs-Retail follow-ups. Auto-pauses on reply or Set.',
        stepCount: 6,
        autoPauseOnReply: true,
        autoPauseOnSet: true,
        active: true,
      },
      {
        id: 'ap_fub_pond',
        name: 'FUB Aged Pond Reactivation',
        description: 'Nooks 5-line parallel blitz + 14-day As-Is Cash vs. Retail equity check-in for Follow Up Boss Pond homeowners.',
        stepCount: 5,
        autoPauseOnReply: true,
        autoPauseOnSet: true,
        active: true,
      },
      {
        id: 'ap_cove_investor',
        name: 'Cove 70% ARV Investor Follow-Up',
        description: '48-hr Cove Lending 70% ARV hard-money underwriting touch + KC Team back-end MLS Re-List commitment.',
        stepCount: 4,
        autoPauseOnReply: true,
        autoPauseOnSet: true,
        active: true,
      },
    ],
    actionPlanEnrollments: [
      {
        id: 'ap_enr_mb_kayla',
        contactId: fsContactIdFor('mb_beta_lead_02'),
        prospectId: fsContactIdFor('mb_beta_lead_02'),
        assignmentId: assignmentIdFor('mb_beta_lead_02'),
        masterLeadId: 'mb_beta_lead_02',
        actionPlanId: 'ap_speed_to_lead',
        planName: 'Move Buyers <5m Speed-to-Lead Blitz',
        status: 'ACTIVE',
        pauseReason: '',
        currentStep: 1,
        enrolledAt: minsAgoIso(3),
        updatedAt: minsAgoIso(1),
      },
      {
        id: 'ap_enr_mb_sandra',
        contactId: fsContactIdFor('mb_beta_lead_08'),
        prospectId: fsContactIdFor('mb_beta_lead_08'),
        assignmentId: assignmentIdFor('mb_beta_lead_08'),
        masterLeadId: 'mb_beta_lead_08',
        actionPlanId: 'ap_speed_to_lead',
        planName: 'Move Buyers <5m Speed-to-Lead Blitz',
        status: 'PAUSED_ON_REPLY',
        pauseReason: 'Auto-paused when Sandra Maki replied via 2-way SMS',
        currentStep: 2,
        enrolledAt: hoursAgoIso(5),
        pausedAt: hoursAgoIso(2),
        updatedAt: hoursAgoIso(2),
      },
      {
        id: 'ap_enr_mb_trevor',
        contactId: fsContactIdFor('mb_beta_lead_03'),
        prospectId: fsContactIdFor('mb_beta_lead_03'),
        assignmentId: assignmentIdFor('mb_beta_lead_03'),
        masterLeadId: 'mb_beta_lead_03',
        actionPlanId: 'ap_speed_to_lead',
        planName: 'Move Buyers <5m Speed-to-Lead Blitz',
        status: 'PAUSED_ON_SET',
        pauseReason: 'Auto-paused when Samira booked 10:00 AM CT Set',
        currentStep: 2,
        enrolledAt: hoursAgoIso(4),
        pausedAt: hoursAgoIso(3.8),
        updatedAt: hoursAgoIso(3.8),
      },
    ],
    leadFlowRules: [
      {
        id: 'lf_move_buyers_web',
        sourceKey: 'MOVE_BUYERS_WEB',
        sourceLabel: 'movebuyers.com Web Inquiry',
        routingMode: 'FIRST_TO_CLAIM_POND',
        targetPondId: 'pond_move_buyers_inbound',
        actionPlanId: 'ap_speed_to_lead',
        roundRobinUids: ['samira_isa', 'meghan_acq'],
        active: true,
      },
      {
        id: 'lf_fub_import',
        sourceKey: 'FUB_IMPORT',
        sourceLabel: 'Follow Up Boss Pond Import',
        routingMode: 'FIRST_TO_CLAIM_POND',
        targetPondId: 'pond_fub_migrated',
        actionPlanId: 'ap_fub_pond',
        roundRobinUids: ['samira_isa'],
        active: true,
      },
      {
        id: 'lf_cove_lending_web',
        sourceKey: 'COVE_LENDING_WEB',
        sourceLabel: 'Cove Lending 70% ARV Inquiry',
        routingMode: 'ROUND_ROBIN',
        targetPondId: null,
        actionPlanId: 'ap_cove_investor',
        roundRobinUids: ['samira_isa', 'kristi_cove_lo'],
        active: true,
      },
      {
        id: 'lf_email_parser',
        sourceKey: 'EMAIL_PARSER',
        sourceLabel: 'Email Parser / Portal Leads',
        routingMode: 'FIRST_TO_CLAIM_POND',
        targetPondId: 'pond_move_buyers_inbound',
        actionPlanId: 'ap_speed_to_lead',
        roundRobinUids: ['samira_isa', 'meghan_acq'],
        active: true,
      },
    ],
    ponds: [
      {
        id: 'pond_move_buyers_inbound',
        name: 'Move Buyers Web Inbound Pond',
        description: 'Speed-to-Lead <5m movebuyers.com cash-offer & portal inquiries awaiting first-to-claim ISA dial.',
        slaMinutes: 15,
        reclaimPolicy: 'AUTO_RECLAIM_15M',
      },
      {
        id: 'pond_fub_migrated',
        name: 'FUB Historical Reactivation Pond',
        description: 'Past Guaranteed Offer homeowners migrated from Follow Up Boss for DialStack / Nooks reactivation.',
        slaMinutes: 1440,
        reclaimPolicy: 'AUTO_RECLAIM_24H',
      },
    ],
    handoffs: [
      {
        id: 'deal_mb_acq_sorenson_1',
        prospectId: fsContactIdFor('mb_beta_lead_01'),
        contactId: fsContactIdFor('mb_beta_lead_01'),
        assignmentId: assignmentIdFor('mb_beta_lead_01'),
        masterLeadId: 'mb_beta_lead_01',
        dealLeg: 'ACQUISITION',
        programType: 'MOVE_BUYERS_CASH',
        agreementType: 'Residential Purchase Agreement / Offer',
        dealSide: 'Acquisition',
        name: 'Derek Sorenson',
        propertyAddress: '4120 Garland Ln N, Plymouth, MN 55446',
        parcelId: 'HE-2811822-01',
        arvUsd: 435000,
        rehabEstUsd: 48000,
        estValue: '$256,500',
        numericValue: 256500,
        earnestMoney: 5000,
        coveStatus: 'FUNDED_70_ARV',
        coveLoanAmountUsd: 304500,
        commissionPct: 0, // cash acquisition: Move Buyers earns the spread on the Leg-2 re-list, not a brokerage commission
        estCommission: 0,
        isaName: 'Samira Patel (ISA)',
        agentName: 'Meghan Lindahl-Ops (Acquisitions)',
        coveLoName: 'Kristi Johnson (Cove Lending)',
        stage: 'Closed',
        targetCloseDate: '2026-11-28',
        externalDealId: 'env_mb_acq_4120',
        sentAt: '2026-11-14T15:00:00.000Z',
      },
      {
        id: 'deal_mb_relist_sorenson_2',
        parentDealId: 'deal_mb_acq_sorenson_1',
        prospectId: fsContactIdFor('mb_beta_lead_01'),
        contactId: fsContactIdFor('mb_beta_lead_01'),
        assignmentId: assignmentIdFor('mb_beta_lead_01'),
        masterLeadId: 'mb_beta_lead_01',
        dealLeg: 'RELIST_LISTING',
        programType: 'MOVE_BUYERS_MLS_RELIST',
        agreementType: 'Exclusive Right-to-Sell Listing Agreement',
        dealSide: 'Listing (MLS Re-List)',
        name: 'Move Buyers Disposition — 4120 Garland Ln N',
        propertyAddress: '4120 Garland Ln N, Plymouth, MN 55446',
        parcelId: 'HE-2811822-01',
        arvUsd: 435000,
        rehabEstUsd: 48000,
        estValue: '$435,000',
        numericValue: 435000,
        coveStatus: 'PAYOFF_AT_CLOSING',
        coveLoanAmountUsd: 304500,
        commissionPct: 3.0,
        estCommission: 13050,
        isaName: 'Samira Patel (ISA)',
        agentName: 'Kerby Skurat (KC Team Listing)',
        coveLoName: 'Kristi Johnson (Cove Lending)',
        stage: 'Under Contract',
        targetCloseDate: '2027-01-15',
        externalDealId: 'env_mb_relist_4120',
        sentAt: '2026-12-10T16:30:00.000Z',
      },
      {
        id: 'deal_mb_acq_olsen_1',
        prospectId: fsContactIdFor('mb_beta_lead_04'),
        contactId: fsContactIdFor('mb_beta_lead_04'),
        assignmentId: assignmentIdFor('mb_beta_lead_04'),
        masterLeadId: 'mb_beta_lead_04',
        dealLeg: 'ACQUISITION',
        programType: 'MOVE_BUYERS_CASH',
        agreementType: 'Residential Purchase Agreement / Offer',
        dealSide: 'Acquisition',
        name: 'Brianna Olsen',
        propertyAddress: '3815 Kipling Ave, St. Louis Park, MN 55416',
        parcelId: 'HE-0702824-04',
        arvUsd: 625000,
        rehabEstUsd: 55000,
        estValue: '$382,500',
        numericValue: 382500,
        earnestMoney: 5000,
        coveStatus: 'FUNDED_70_ARV',
        coveLoanAmountUsd: 437500,
        commissionPct: 0,
        estCommission: 0,
        isaName: 'Samira Patel (ISA)',
        agentName: 'Kerby Skurat',
        coveLoName: 'Kristi Johnson (Cove Lending)',
        stage: 'Closed',
        clickTransactionsStatus: 'ACQUISITION_CLOSED',
        milestone: 'ACQUISITION_CLOSED',
        targetCloseDate: '2026-12-14',
        externalDealId: 'env_mb_acq_3815',
        sentAt: '2026-12-01T15:00:00.000Z',
      },
    ],
    appointments: [
      {
        id: 'appt_mb_1',
        contactId: fsContactIdFor('mb_beta_lead_03'),
        prospectId: fsContactIdFor('mb_beta_lead_03'),
        assignmentId: assignmentIdFor('mb_beta_lead_03'),
        masterLeadId: 'mb_beta_lead_03',
        contactName: 'Trevor Kowalski',
        propertyAddress: '11240 Jefferson St NE, Blaine, MN',
        setByName: 'Samira Patel (ISA)',
        hostName: 'Meghan Lindahl-Ops (Acquisitions)',
        coveLoName: 'Kristi Johnson (Cove Lending)',
        appointmentType: 'MOVE_BUYERS_CASH_WALKTHROUGH',
        calendarProvider: 'OUTLOOK',
        status: 'SET',
        createdAt: safeHoursAgoIso(3.8),
        startAt: tomorrow10AmCt,
        setNotes: 'Compare 14-day Move Buyers cash offer ($238,500) vs KC Team retail net-sheet.',
      },
      {
        id: 'appt_mb_2',
        contactId: fsContactIdFor('mb_beta_lead_04'),
        prospectId: fsContactIdFor('mb_beta_lead_04'),
        assignmentId: assignmentIdFor('mb_beta_lead_04'),
        masterLeadId: 'mb_beta_lead_04',
        contactName: 'Brianna Olsen',
        propertyAddress: '3815 Kipling Ave, St. Louis Park, MN',
        setByName: 'Samira Patel (ISA)',
        hostName: 'Kerby Skurat',
        coveLoName: 'Kristi Johnson (Cove Lending)',
        appointmentType: 'MOVE_BUYERS_CASH_WALKTHROUGH',
        calendarProvider: 'GOOGLE',
        status: 'MET',
        createdAt: new Date(nowMs - 6 * 86400_000).toISOString(),
        startAt: chicagoBusinessDayAtIso(nowMs, 2, 13, 0),
        metAt: chicagoBusinessDayAtIso(nowMs, 2, 14, 15),
        metNotes: 'Walked property — ARV $625K, Rehab $55K, presenting $382,500 As-Is Cash vs $540K+ Retail.',
      },
      {
        id: 'appt_mb_3',
        contactId: fsContactIdFor('mb_beta_lead_10'),
        prospectId: fsContactIdFor('mb_beta_lead_10'),
        assignmentId: assignmentIdFor('mb_beta_lead_10'),
        masterLeadId: 'mb_beta_lead_10',
        contactName: 'Denise Schultz',
        propertyAddress: '2195 County Rd D E, Maplewood, MN',
        setByName: 'Samira Patel (ISA)',
        hostName: 'Meghan Lindahl-Ops (Acquisitions)',
        appointmentType: 'MOVE_BUYERS_CASH_WALKTHROUGH',
        calendarProvider: 'OUTLOOK',
        status: 'NO_SHOW',
        createdAt: new Date(nowMs - 8 * 86400_000).toISOString(),
        startAt: chicagoBusinessDayAtIso(nowMs, 3, 11, 0),
        setNotes: 'Weather cancellation — ISA calling to reschedule.',
      },
      {
        id: 'appt_mb_4',
        contactId: fsContactIdFor('mb_beta_lead_05'),
        prospectId: fsContactIdFor('mb_beta_lead_05'),
        assignmentId: assignmentIdFor('mb_beta_lead_05'),
        masterLeadId: 'mb_beta_lead_05',
        contactName: 'Marcus Vang — Northstar Rehabs LLC',
        propertyAddress: '6920 Humboldt Ave S, Richfield, MN',
        setByName: 'Samira Patel (ISA)',
        hostName: 'Meghan Lindahl-Ops (Acquisitions)',
        coveLoName: 'Kristi Johnson (Cove Lending)',
        appointmentType: 'COVE_BRIDGE_UNDERWRITING',
        calendarProvider: 'OUTLOOK',
        status: 'MET',
        createdAt: chicagoBusinessDayAtIso(nowMs, 2, 10, 0),
        startAt: chicagoBusinessDayAtIso(nowMs, 2, 15, 30),
        metAt: chicagoBusinessDayAtIso(nowMs, 2, 16, 15),
        metNotes: 'Reviewed $62K Richfield rehab scope & Cove 70% ARV loan request ($322K max) — submitted for LO underwriting.',
      },
    ],
    smsMessages: [
      {
        id: 'sms_mb_kayla_1',
        contactId: fsContactIdFor('mb_beta_lead_02'),
        masterLeadId: 'mb_beta_lead_02',
        direction: 'OUTBOUND',
        fromE164: '+16125550199',
        toE164: '+16125550148',
        provider: 'WIREBIRD',
        body: 'Hi Kayla — Samira with Move Buyers & the Kerby & Cristina Team. Saw your request on 13420 82nd Ave N in Maple Grove. Want to compare our 14-day as-is cash offer alongside a full retail net-sheet for your Denver move? Reply STOP to opt out.',
        createdAt: minsAgoIso(2),
      },
      {
        id: 'sms_mb_sandra_1',
        contactId: fsContactIdFor('mb_beta_lead_08'),
        masterLeadId: 'mb_beta_lead_08',
        direction: 'OUTBOUND',
        fromE164: '+19525550143',
        toE164: '+19525550154',
        provider: 'WIREBIRD',
        body: 'Hi Sandra — following up on your Move Buyers mailer inquiry for 312 12th Ave N in Hopkins. We can prepare both an as-is 14-day cash offer and a retail net-sheet. Reply STOP to opt out.',
        createdAt: new Date(safeMs(3)).toISOString(),
      },
      {
        id: 'sms_mb_sandra_2',
        contactId: fsContactIdFor('mb_beta_lead_08'),
        masterLeadId: 'mb_beta_lead_08',
        direction: 'INBOUND',
        fromE164: '+19525550154',
        toE164: '+19525550143',
        provider: 'WIREBIRD',
        body: 'Does Move Buyers cover standard closing costs and let us leave unwanted items in the garage if we take the as-is cash offer?',
        createdAt: new Date(safeMs(3) + 55 * 60_000).toISOString(),
      },
      {
        id: 'sms_mb_trevor_1',
        contactId: fsContactIdFor('mb_beta_lead_03'),
        masterLeadId: 'mb_beta_lead_03',
        direction: 'OUTBOUND',
        fromE164: '+17635550142',
        toE164: '+17635550162',
        provider: 'WIREBIRD',
        body: 'Hi Trevor — confirming your 10:00 AM CT walkthrough tomorrow at 11240 Jefferson St NE in Blaine with Meghan from Move Buyers to review your 14-day cash offer vs retail net-sheet. Reply STOP to opt out.',
        createdAt: new Date(safeMs(3.5)).toISOString(),
      },
      {
        id: 'sms_mb_trevor_2',
        contactId: fsContactIdFor('mb_beta_lead_03'),
        masterLeadId: 'mb_beta_lead_03',
        direction: 'INBOUND',
        fromE164: '+17635550162',
        toE164: '+17635550142',
        provider: 'WIREBIRD',
        body: 'Confirmed for 10:00 AM CT tomorrow — appreciate you bringing both the as-is cash offer and retail listing comparison!',
        createdAt: new Date(safeMs(3.5) + 25 * 60_000).toISOString(),
      },
    ],
    callLogs: [
      {
        id: 'call_mb_trevor_1',
        contactId: fsContactIdFor('mb_beta_lead_03'),
        masterLeadId: 'mb_beta_lead_03',
        provider: 'DIALSTACK',
        direction: 'OUTBOUND',
        fromE164: '+17635550142',
        toE164: '+17635550162',
        durationSec: 220,
        disposition: 'Appointment Set (Outlook 10:00 AM CT)',
        aiSummary: 'Qualified basement water mitigation scope (~$38K rehab, $395K ARV); booked 10:00 AM CT walkthrough with Meghan.',
        createdAt: safeHoursAgoIso(3.8),
      },
      {
        id: 'call_mb_halverson_1',
        contactId: fsContactIdFor('mb_beta_lead_09'),
        masterLeadId: 'mb_beta_lead_09',
        provider: 'NOOKS',
        direction: 'OUTBOUND',
        fromE164: '+17635550142',
        toE164: '+17635550189',
        durationSec: 145,
        disposition: 'Live Connect — Requested 3-Option Equity Report',
        aiSummary: '0.42-mi Plymouth ripple neighbor near 4120 Garland Ln N re-list; trustee requested 1-page equity comparison.',
        createdAt: safeHoursAgoIso(5.5),
      },
    ],
    updatedAt: nowIso,
  };
}

async function ensureAuthUser(auth, email, displayName, password) {
  try {
    const existing = await auth.getUserByEmail(email);
    await auth.updateUser(existing.uid, { displayName, emailVerified: true, password });
    return { uid: existing.uid, created: false };
  } catch (err) {
    if (err?.code !== 'auth/user-not-found') throw err;
    const created = await auth.createUser({ email, password, displayName, emailVerified: true });
    return { uid: created.uid, created: true };
  }
}

async function main() {
  if (HELP) {
    console.log('Usage: node scripts/provision_move_buyers_beta.js [--apply] [--reset-suppressions] [--force-hours] (requires CC_SEAT_PASSWORD env var when --apply is set; refuses to seed outside 9 AM-8 PM CT unless --force-hours)');
    return;
  }

  const nowMs = Date.now();
  const leads = buildMoveBuyersLeads(nowMs);
  const clickAnalyticsPayload = buildMoveBuyersClickAnalytics(nowMs);

  if (DRY_RUN) {
    console.log(JSON.stringify({
      mode: 'dry-run',
      email: EMAIL,
      clickCompanyId: clickAnalyticsPayload.clickCompanyId,
      leads: leads.length,
      pondsSeeded: clickAnalyticsPayload.ponds.length,
      chainedDealsSeeded: clickAnalyticsPayload.handoffs.length,
      relistPromptReadyDeals: 1,
      actionPlansSeeded: clickAnalyticsPayload.actionPlans.length,
      actionPlanEnrollmentsSeeded: clickAnalyticsPayload.actionPlanEnrollments.length,
      leadFlowRulesSeeded: clickAnalyticsPayload.leadFlowRules.length,
      winTheDayTargetPts: clickAnalyticsPayload.winTheDayConfig.dailyTargetPts,
      appointmentsSeeded: clickAnalyticsPayload.appointments.length,
      smsMessagesSeeded: clickAnalyticsPayload.smsMessages.length,
      smsThreadsSeeded: 3,
      callLogsSeeded: clickAnalyticsPayload.callLogs.length,
    }, null, 2));
    return;
  }

  if (!PASSWORD) {
    throw new Error('Set CC_SEAT_PASSWORD in environment when running with --apply.');
  }

  const _ctHour = chicagoHour(nowMs);
  if ((_ctHour < 9 || _ctHour >= 20) && !process.argv.includes('--force-hours')) {
    throw new Error(`Refusing to seed at ${_ctHour}:00 America/Chicago: seeded 'minutes ago' texts/calls would show outside the 9 AM–8 PM TCPA window. Re-run between 9 AM and 8 PM CT, or pass --force-hours.`);
  }

  const admin = require(path.join(__dirname, '../functions/node_modules/firebase-admin'));
  const saPath = path.join(__dirname, 'serviceAccountKey.json');
  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert(require(saPath)) });
  }
  const db = admin.firestore();
  const auth = admin.auth();

  const now = new Date(nowMs).toISOString();
  const { uid, created } = await ensureAuthUser(auth, EMAIL, DISPLAY_NAME, PASSWORD);

  if (process.argv.includes('--reset-suppressions')) {
    // Demo reset: clear Do-Not-Contact entries created during audits/demos for this seat only (ownerUid == seat uid).
    const supSnap = await db.collection('suppression_registry').where('ownerUid', '==', uid).get();
    if (!supSnap.empty) {
      const supBatch = db.batch();
      supSnap.docs.forEach(d => supBatch.delete(d.ref));
      await supBatch.commit();
    }
    console.log(`Cleared ${supSnap.size} suppression_registry entr${supSnap.size === 1 ? 'y' : 'ies'} for ${EMAIL}`);
  }

  const batch = db.batch();
  leads.forEach((lead, idx) => {
    const cleanFirst = lead.firstName.trim();
    const cleanLast = lead.lastName.trim();
    batch.set(db.collection('master_leads').doc(lead.id), {
      ...lead,
      firstName: cleanFirst,
      lastName: cleanLast,
      vertical: 'real_estate',
      eligibleForAdvisorRouting: false,
      updatedAt: now,
    }, { merge: true });

    batch.set(db.collection('lead_assignments').doc(assignmentIdFor(lead.id)), {
      masterLeadId: lead.id,
      ownerUid: uid,
      advisorUid: uid,
      vertical: 'real_estate',
      ownershipStatus: 'active',
      assignedBy: 'provision_move_buyers_beta_v2',
      firstName: cleanFirst,
      lastName: cleanLast,
      fullName: lead.fullName,
      niche: lead.niche,
      nicheId: lead.nicheId,
      county: lead.county || '',
      pondId: lead.pondId || null,
      arvUsd: lead.arvUsd || null,
      rehabEstUsd: lead.rehabEstUsd || null,
      isReinquiry: Boolean(lead.isReinquiry),
      leadReceivedMinutesAgo: lead.leadReceivedMinutesAgo ?? null,
      leadReceivedAt: lead.leadReceivedAt || null,
      smsOptIn: Boolean(lead.smsOptIn),
      isaName: lead.isaName || '',
      agentName: lead.agentName || '',
      coveLoName: lead.coveLoName || '',
      coveStatus: lead.coveStatus || '',
      coveLoanAmountUsd: lead.coveLoanAmountUsd || null,
      dealLeg: lead.dealLeg || null,
      programType: lead.programType || null,
      status: lead.status,
      advisorStatus: lead.status,
      notes: lead.notes,
      priorityScore: lead.isReinquiry ? 98 : 91,
      ...(idx === 0 ? { clickAnalyticsSnapshot: clickAnalyticsPayload } : {}),
      assignedAt: now,
      updatedAt: now,
    }, { merge: true });
  });

  batch.set(db.collection('advisor_pool').doc(uid), {
    uid,
    email: EMAIL,
    displayName: DISPLAY_NAME,
    app: 'click_contacts',
    vertical: 'real_estate',
    firmName: FIRM_NAME,
    nicheIds: ['re-cash-offer', 're-inherited-cash', 're-pond-reactivation', 're-investors'],
    licensedStates: ['MN'],
    serviceStates: ['MN'],
    plan: 'team',
    routingTier: 'team',
    subscriptionStatus: 'active',
    activeLeadCap: 125,
    activeLeadCount: leads.length,
    calendarCapacity: 20,
    capPolicy: 'hard',
    eligibleForRouting: false,
    cohort: 'Click-Lab-Move-Buyers-Beta',
    pilotAdvisor: true,
    onboardingComplete: true,
    ...(created ? { createdAt: now } : {}),
    updatedAt: now,
  }, { merge: true });

  batch.set(db.collection('advisor_settings').doc(uid), {
    uid,
    activeVertical: 'real_estate',
    bookingLink: BOOKING_LINK,
    bookingLinkUpdatedAt: now,
    verticalUpdatedAt: now,
    updatedAt: now,
  }, { merge: true });

  batch.set(db.collection('users').doc(uid).collection('data').doc('advisorProfile'), {
    uid,
    email: EMAIL,
    displayName: DISPLAY_NAME,
    vertical: 'real_estate',
    advisorType: 'Move Buyers Acquisitions + Cove Lending Desk',
    firmName: FIRM_NAME,
    clickCompanyId: clickAnalyticsPayload.clickCompanyId,
    role: 'ADMIN',
    bookingLink: BOOKING_LINK,
    licensedStates: ['MN'],
    officeLocations: [{ city: 'Plymouth', state: 'MN' }],
    nicheIds: ['re-cash-offer', 're-inherited-cash', 're-pond-reactivation', 're-investors'],
    activeLeadCap: 125,
    calendarCapacity: 20,
    updatedAt: now,
  }, { merge: true });

  batch.set(
    db.collection('users').doc(uid).collection('data').doc('clickAnalytics'),
    clickAnalyticsPayload,
    { merge: true }
  );

  await batch.commit();
  console.log(JSON.stringify({
    mode: 'applied',
    email: EMAIL,
    uid,
    authCreated: created,
    clickCompanyId: clickAnalyticsPayload.clickCompanyId,
    leadsProvisioned: leads.length,
    pondsSeeded: clickAnalyticsPayload.ponds.length,
    chainedDealsSeeded: clickAnalyticsPayload.handoffs.length,
    relistPromptReadyDeals: 1,
    actionPlanEnrollmentsSeeded: clickAnalyticsPayload.actionPlanEnrollments.length,
    leadFlowRulesSeeded: clickAnalyticsPayload.leadFlowRules.length,
    appointmentsSeeded: clickAnalyticsPayload.appointments.length,
    smsMessagesSeeded: clickAnalyticsPayload.smsMessages.length,
    callLogsSeeded: clickAnalyticsPayload.callLogs.length,
  }, null, 2));
}

if (require.main === module) {
  main().catch(err => {
    console.error('Move Buyers Beta provisioning failed:', err.message);
    process.exit(1);
  });
}

module.exports = {
  EMAIL,
  DISPLAY_NAME,
  FIRM_NAME,
  BOOKING_LINK,
  fsContactIdFor,
  assignmentIdFor,
  buildMoveBuyersLeads,
  buildMoveBuyersClickAnalytics,
};
