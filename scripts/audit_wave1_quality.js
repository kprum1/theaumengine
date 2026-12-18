#!/usr/bin/env node
'use strict';
/**
 * audit_wave1_quality.js
 * Read-only 20-lead-per-niche data quality audit across Wave 1 niches and Jeremy Steward's cohort.
 * Checks:
 *  - True contact coverage (excluding demo_lead_* and masked values)
 *  - Leaked April 9 sample_leads.json synthetic fixtures
 *  - Email syntax + DNS MX resolution
 *  - Name-to-email plausibility + duplicate/shared emails
 *  - Phone validity + 555 fake numbers + shared clinic/switchboard numbers
 */

const fs    = require('fs');
const path  = require('path');
const dns   = require('dns').promises;
const admin = require('firebase-admin');

admin.initializeApp({ credential: admin.credential.cert(require('./serviceAccountKey.json')) });
const db = admin.firestore();

const SAMPLE_FIXTURES = (() => {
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

const mxCache = {};
async function hasMx(domain) {
  const d = (domain || '').toLowerCase().trim();
  if (!d) return false;
  if (d in mxCache) return mxCache[d];
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const recs = await Promise.race([
        dns.resolveMx(d),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000)),
      ]);
      if (Array.isArray(recs) && recs.length > 0) {
        mxCache[d] = true;
        return true;
      }
    } catch { /* retry once */ }
  }
  mxCache[d] = false;
  return false;
}

function classifyEmailName(first, last, email) {
  const local = (email.split('@')[0] || '').toLowerCase().replace(/[^a-z]/g, '');
  const f = (first || '').toLowerCase().replace(/[^a-z]/g, '');
  const l = (last || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!f || !l || !local) return 'unknown';
  if (local.includes(l) || (f.length >= 3 && local.includes(f))) return 'match';
  if (local.startsWith(f[0]) && local.includes(l.slice(0, 3))) return 'likely_match';
  if (/^(info|contact|office|admin|hello|support|sales|team|mail|comms)/.test(local)) return 'generic_role';
  return 'mismatch_suspect';
}

function checkPhone(raw) {
  const s = toStr(raw);
  if (!s) return { ok: false, reason: 'missing', norm: '' };
  const d = s.replace(/\D/g, '');
  const ten = d.length === 11 && d[0] === '1' ? d.slice(1) : d;
  if (ten.length !== 10) return { ok: false, reason: `bad_len_${ten.length}`, norm: '' };
  if (/^(\d)\1{9}$/.test(ten) || ten.startsWith('000') || ten.slice(3, 6) === '555') {
    return { ok: false, reason: 'fake_555_or_repeated', norm: '' };
  }
  return { ok: true, reason: 'ok', norm: ten };
}

async function main() {
  const [laSnap, mlSnap] = await Promise.all([
    db.collection('lead_assignments').get(),
    db.collection('master_leads').get(),
  ]);

  const mlMap = {};
  mlSnap.docs.forEach(d => {
    const x = d.data();
    if (!(x.source || '').includes('Demo') && !d.id.startsWith('demo_')) {
      mlMap[d.id] = { id: d.id, ...x };
    }
  });

  const laByMl = {};
  laSnap.docs.forEach(d => {
    const a = d.data();
    if (a.masterLeadId && a.ownershipStatus !== 'released' && !laByMl[a.masterLeadId]) {
      laByMl[a.masterLeadId] = { assignDocId: d.id, ...a };
    }
  });

  const emailFreq = {};
  const phoneFreq = {};
  const leads = Object.values(mlMap).map(m => {
    const a = laByMl[m.id] || {};
    const email = (isUsable(a.email) ? toStr(a.email) : isUsable(a.emailAddress) ? toStr(a.emailAddress) : isUsable(m.email) ? toStr(m.email) : isUsable(m.emailAddress) ? toStr(m.emailAddress) : '').toLowerCase();
    const phone = isUsable(a.phone) ? toStr(a.phone) : isUsable(a.phoneNumber) ? toStr(a.phoneNumber) : isUsable(m.phone) ? toStr(m.phone) : isUsable(m.phoneNumber) ? toStr(m.phoneNumber) : '';
    const li    = isUsable(a.linkedInUrl) ? toStr(a.linkedInUrl) : isUsable(m.linkedInUrl) ? toStr(m.linkedInUrl) : isUsable(m.linkedin_url) ? toStr(m.linkedin_url) : '';
    const pChk  = checkPhone(phone);
    if (email) emailFreq[email] = (emailFreq[email] || 0) + 1;
    if (pChk.ok) phoneFreq[pChk.norm] = (phoneFreq[pChk.norm] || 0) + 1;
    return {
      masterLeadId: m.id,
      assignDocId: a.assignDocId || null,
      ownerUid: a.ownerUid || 'unassigned',
      firstName: (a.firstName || m.firstName || '').trim(),
      lastName: (a.lastName || m.lastName || '').trim(),
      nicheId: m.nicheId || 'unknown',
      email,
      phone,
      phoneChk: pChk,
      li,
      isSampleFixture: SAMPLE_FIXTURES.has(email),
    };
  });

  const leakedFixtures = leads.filter(l => l.isSampleFixture);
  console.log(`\n=== LEAKED APRIL 9 SAMPLE FIXTURES IN PRODUCTION (${leakedFixtures.length}) ===`);
  leakedFixtures.forEach(l => {
    console.log(`  ${l.firstName} ${l.lastName} | ${l.nicheId} | ${l.email} | owner=${l.ownerUid} | master=${l.masterLeadId}`);
  });

  const niches = [
    'physicians', 'c-suite-executives', 'henrys', 'dentists',
    'aircraft-owners', 'law-partners', 're-developers', 'business-owners',
  ];

  console.log('\n=== 20-LEAD QUALITY AUDIT PER WAVE 1 NICHE ===');
  for (const niche of niches) {
    const pool = leads.filter(l => l.nicheId === niche && (l.email || l.phone || l.li) && !l.isSampleFixture);
    pool.sort((a, b) => ((b.email ? 2 : 0) + (b.phoneChk.ok ? 1 : 0)) - ((a.email ? 2 : 0) + (a.phoneChk.ok ? 1 : 0)));
    const sample = pool.slice(0, 20);
    let eCnt = 0, mxOk = 0, mxFail = 0, dupEmail = 0, mismatch = 0, generic = 0;
    let pCnt = 0, pValid = 0, pShared = 0, liCnt = 0, verifiedReady = 0;

    for (const l of sample) {
      let emailClean = false;
      if (l.email) {
        eCnt++;
        const dom = l.email.split('@')[1] || '';
        const mx = await hasMx(dom);
        if (mx) mxOk++; else mxFail++;
        if (emailFreq[l.email] > 1) dupEmail++;
        const cls = classifyEmailName(l.firstName, l.lastName, l.email);
        if (cls === 'mismatch_suspect') mismatch++;
        if (cls === 'generic_role') generic++;
        emailClean = mx && emailFreq[l.email] === 1 && (cls === 'match' || cls === 'likely_match');
      }
      if (l.phone) {
        pCnt++;
        if (l.phoneChk.ok) pValid++;
        if (l.phoneChk.norm && phoneFreq[l.phoneChk.norm] > 1) pShared++;
      }
      if (l.li) liCnt++;
      if (emailClean || (l.phoneChk.ok && phoneFreq[l.phoneChk.norm] === 1)) verifiedReady++;
    }

    console.log(
      `${niche.padEnd(22)} | pool=${String(pool.length).padEnd(4)} | n=${String(sample.length).padEnd(2)} | ` +
      `email=${eCnt} (MX:${mxOk}/${eCnt}, dup:${dupEmail}, mismatch:${mismatch}, role:${generic}) | ` +
      `phone=${pCnt} (ok:${pValid}, shared:${pShared}) | li=${liCnt} | cleanReady=${verifiedReady}/${sample.length}`
    );
  }

  // Kosal operator pool reusable clean leads
  const kosalClean = [];
  for (const l of leads) {
    if (l.ownerUid !== 'FvEWqsETjbU602nLfHaJUaUkWkS2' || l.isSampleFixture || !l.email) continue;
    const dom = l.email.split('@')[1] || '';
    const mx = await hasMx(dom);
    const cls = classifyEmailName(l.firstName, l.lastName, l.email);
    if (mx && emailFreq[l.email] === 1 && (cls === 'match' || cls === 'likely_match')) {
      kosalClean.push(l);
    }
  }
  const byNicheKosal = {};
  kosalClean.forEach(l => { byNicheKosal[l.nicheId] = (byNicheKosal[l.nicheId] || 0) + 1; });
  console.log(`\n=== CLEAN VERIFIED LEADS IN KOSAL OPERATOR POOL (${kosalClean.length}) ===`);
  console.log(byNicheKosal);

  process.exit(0);
}

main().catch(err => {
  console.error('Audit failed:', err);
  process.exit(1);
});
