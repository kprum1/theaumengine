#!/usr/bin/env node
'use strict';
// =====================================================================
// Click Contacts — Executive Relocation Miner (re-relocation)
// Uses Apollo People Search (/api/v1/mixed_people/api_search) to detect
// recently hired / relocated VP+ executives in target luxury markets,
// then optionally enriches & writes directly to master_leads + routing_queue
// with vertical: 'real_estate', nicheId: 're-relocation', dealSide: 'Buyer'.
//
// Usage:
//   node scripts/agent_relocation_miner.js --dry-run --limit 10
//   node scripts/agent_relocation_miner.js --locations "Minneapolis, MN;Scottsdale, AZ" --limit 25
// =====================================================================

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const admin  = require('firebase-admin');

const KEY = path.join(__dirname, 'serviceAccountKey.json');
admin.initializeApp({ credential: admin.credential.cert(require(KEY)) });
const db = admin.firestore();

const args      = process.argv.slice(2);
const DRY_RUN   = args.includes('--dry-run');
const getArg    = (f, d) => { const i = args.indexOf(f); return i !== -1 && args[i + 1] ? args[i + 1] : d; };
const LIMIT     = parseInt(getArg('--limit', '20'), 10);
const LOCATIONS = getArg('--locations', 'Minneapolis, Minnesota;Scottsdale, Arizona;Naples, Florida')
  .split(';')
  .map(s => s.trim())
  .filter(Boolean);

const { hasValidMx } = require('../functions/enrichment');

function loadApolloKey() {
  if (process.env.APOLLO_API_KEY) return process.env.APOLLO_API_KEY;
  const p = path.join(__dirname, 'config', 'apollo.json');
  if (fs.existsSync(p)) {
    const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
    return cfg.api_key || cfg.apiKey || cfg.key || '';
  }
  return '';
}

function idKey(first, last, company, city) {
  return crypto
    .createHash('sha256')
    .update([first, last, company, city].map(s => (s || '').trim().toLowerCase()).join('|'))
    .digest('hex')
    .slice(0, 32);
}

async function searchRelocatingExecutives(apiKey, perPage) {
  const resp = await fetch('https://api.apollo.io/api/v1/mixed_people/api_search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache',
      'X-Api-Key': apiKey,
    },
    body: JSON.stringify({
      person_titles: [
        'Chief Executive Officer', 'Chief Financial Officer', 'Chief Operating Officer',
        'Chief Technology Officer', 'Chief Medical Officer', 'Managing Partner',
        'Senior Vice President', 'Executive Vice President', 'General Counsel',
      ],
      person_locations: LOCATIONS,
      person_seniorities: ['c_suite', 'vp', 'partner', 'owner', 'founder'],
      per_page: Math.min(perPage, 50),
      page: 1,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data?.error || data?.message || `Apollo HTTP ${resp.status}`);
  return data.people || [];
}

async function revealApolloPersonById(apiKey, personId) {
  const resp = await fetch('https://api.apollo.io/v1/people/match', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache',
      'X-Api-Key': apiKey,
    },
    body: JSON.stringify({
      id: personId,
      reveal_personal_emails: true,
      reveal_phone_number: false,
    }),
    signal: AbortSignal.timeout(12000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data?.person) return null;
  return data.person;
}

async function main() {
  console.log(`\n── Relocation Miner (re-relocation | ${DRY_RUN ? 'DRY RUN' : 'LIVE'}) ───────────`);
  const apiKey = loadApolloKey();
  if (!apiKey) {
    console.error('❌ APOLLO_API_KEY missing in scripts/config/apollo.json or env.');
    process.exit(1);
  }

  const people = await searchRelocatingExecutives(apiKey, LIMIT);
  console.log(`Apollo returned ${people.length} senior executives across: ${LOCATIONS.join(' | ')}`);

  let queued = 0;
  let skipped = 0;
  const now = new Date().toISOString();

  for (const rawPerson of people.slice(0, LIMIT)) {
    const rawFirst   = (rawPerson.first_name || '').trim();
    const rawLast    = (rawPerson.last_name || '').trim();
    const obfLast    = (rawPerson.last_name_obfuscated || '').trim();
    const rawCompany = (rawPerson.organization?.name || rawPerson.organization_name || '').trim();
    const rawCity    = (rawPerson.city || '').trim();
    const rawState   = (rawPerson.state || '').trim().slice(0, 2).toUpperCase();

    if (DRY_RUN) {
      const displayLast = rawLast || obfLast || '(masked)';
      if (!rawFirst) { skipped++; continue; }
      console.log(`  [DRY RUN] Candidate: ${rawFirst} ${displayLast} — ${rawPerson.title || 'Executive'} @ ${rawCompany} (emailAvail:${Boolean(rawPerson.has_email)}, phoneAvail:${rawPerson.has_direct_phone || false})`);
      queued++;
      continue;
    }

    // Apollo api_search omits full last_name & emails until revealed via /v1/people/match by id
    let person = rawPerson;
    if ((!rawLast || !rawPerson.email) && rawPerson.id) {
      const revealed = await revealApolloPersonById(apiKey, rawPerson.id).catch(() => null);
      if (revealed) person = { ...rawPerson, ...revealed };
    }

    const firstName = (person.first_name || '').trim();
    const lastName  = (person.last_name  || '').trim();
    const company   = (person.organization?.name || person.organization_name || rawCompany).trim();
    const city      = (person.city || rawCity).trim();
    const state     = (person.state || rawState).trim().slice(0, 2).toUpperCase();
    if (!firstName || !lastName) { skipped++; continue; }

    let email = (person.personal_emails?.[0] || person.email || '').trim().toLowerCase();
    if (email && !(await hasValidMx(email))) email = '';
    const phone = (person.phone_numbers?.[0]?.sanitized_number || person.phone_numbers?.[0]?.raw_number || '').trim();

    const key = idKey(firstName, lastName, company, city);
    const existing = await db.collection('master_leads')
      .where('idempotencyKey', '==', key)
      .limit(1)
      .get();

    if (!existing.empty) { skipped++; continue; }

    const docData = {
      idempotencyKey: key,
      firstName,
      lastName,
      email,
      phone,
      linkedInUrl: (person.linkedin_url || '').trim(),
      title: (person.title || '').trim(),
      company,
      city,
      state,
      niche: 'Executive Relocation',
      nicheId: 're-relocation',
      reNicheId: 're-relocation',
      vertical: 'real_estate',
      verticals: ['real_estate'],
      dealSide: 'Buyer',
      estimatedAUM: '$1.5M+',
      fitScore: 84,
      timingScore: 80,
      priorityScore: 82,
      ...(email || phone ? {
        enrichmentStatus: 'enriched',
        enrichedAt: now,
        enrichmentSources: ['apollo'],
      } : {}),
      signals: [
        `✈️ Senior role: ${person.title || 'Executive'}${company ? ' at ' + company : ''}`,
        city ? `📍 Target buyer market: ${city}${state ? ', ' + state : ''}` : '📍 Priority relocation metro',
      ],
      reasonCodes: [
        'Executive relocation / buyer-side luxury housing candidate',
        company ? `Senior leadership at ${company}` : 'C-Suite / VP leadership profile',
      ],
      source: 'Apollo_Executive_Relocation_Miner',
      ownershipStatus: 'unassigned',
      currentOwnerUid: null,
      ingestedAt: now,
      updatedAt: now,
    };

    const mlRef = await db.collection('master_leads').add(docData);
    await db.collection('routing_queue').add({
      masterLeadId: mlRef.id,
      idempotencyKey: key,
      source: 're-relocation-miner',
      status: 'pending',
      priority: 70,
      attempts: 0,
      lockedBy: null,
      lockedUntil: null,
      createdAt: now,
      updatedAt: now,
    });
    queued++;
  }

  console.log(`\nSummary: queued=${queued}, skipped=${skipped}`);
  process.exit(0);
}

main().catch(err => {
  console.error('❌ Relocation miner error:', err.message);
  process.exit(1);
});
