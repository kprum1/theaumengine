// ============================================================
// AUM ENGINE — Cloud Functions Routing Orchestrator
// functions/index.js — Phase C5 (Node.js 22) | Sprint 4 + P2 cap-warning
// ============================================================
// AGENTS (in pipeline order):
//   1. onLeadIngested    — HTTP endpoint (Alfred / CSV / manual)
//   2. processRoutingQueue — scheduled every 5 min
//      ├── checkOwnership
//      ├── runEligibility
//      ├── runScoring
//      └── finalizeAssignment
//   3. runGovernance     — scheduled daily (SLA + stale audit)
//
// ALL writes to Layer 1 collections use Admin SDK.
// Advisor reads use users/{uid}/data/ (Layer 3).
// ============================================================

'use strict';

const functions  = require('firebase-functions');
const { onRequest, onCall } = require('firebase-functions/v2/https');
const { onSchedule }   = require('firebase-functions/v2/scheduler');
const admin      = require('firebase-admin');
const stripe     = require('stripe');  // Stripe SDK
const { inferVerticalMeta, enrichLeadRecord } = require('./enrichment');
const { buildDigestContent } = require('./digest');
const {
  CRM_DISPATCH,
  assertSafeHttpsUrl,
  normalizeLeadPayload,
  sanitizeCrmDocSummary,
} = require('./crm');
const {
  extractDealFromNotesWithGemini,
  generateLocalAdCopyWithGemini,
  fetchStreetViewPreview,
  formatGoogleAdsDataManagerPayload,
} = require('./google_stack');
const {
  verifyClickContractsSignature,
  normalizeClickContractsWebhookPayload,
  applyClickContractsStageUpdate,
} = require('./click_contracts');

admin.initializeApp();
const db = admin.firestore();

// ── Shared helpers ──────────────────────────────────────────
const normalize = {
  name:  s => (s||'').trim().toLowerCase().replace(/[^a-z\s]/g,'').replace(/\s+/g,' '),
  email: s => (s||'').trim().toLowerCase(),
  phone: s => (s||'').replace(/\D/g,'').slice(-10),
  state: s => (s||'').toUpperCase().slice(0,2),
};

const crypto = require('crypto');

// ── CIK sanitizer (Track 3 — C41) ──────────────────────────
// Detects raw SEC CIK identifiers in name fields (e.g. "0001234567")
// and replaces them with empty string + flags needsNameResolution.
// CIK pattern: 7–10 digit numeric string, optionally zero-padded.
const CIK_PATTERN = /^\d{7,10}$/;
function sanitizeCIK(firstName, lastName) {
  const first = (firstName || '').trim();
  const last  = (lastName  || '').trim();
  const isCIK = CIK_PATTERN.test(first) || CIK_PATTERN.test(last) ||
                CIK_PATTERN.test(`${first}${last}`.replace(/\s+/g, ''));
  if (!isCIK) return { firstName: first, lastName: last, cikFlagged: false };
  return { firstName: '', lastName: '', cikFlagged: true };
}

function computeIdempotencyKey(lead) {
  const parts = [
    normalize.name(lead.firstName),
    normalize.name(lead.lastName),
    normalize.email(lead.email),
    normalize.phone(lead.phone),
  ].filter(Boolean);
  if (parts.length < 2) throw new Error('Insufficient identity fields');
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0,32);
}

/**
 * Shared lead document builder for onLeadIngested + alfredIngest.
 * Adds Click Contacts vertical/property metadata and runs server-side
 * Apollo/PDL enrichment when both email and phone are missing.
 */
async function buildMasterLeadDoc({ lead, idempotencyKey, sanitized, source, now }) {
  const verticalMeta = inferVerticalMeta({ ...lead, source });
  const masterLead = {
    idempotencyKey,
    firstName:    sanitized.firstName,
    lastName:     sanitized.lastName,
    ...(sanitized.cikFlagged ? { needsNameResolution: true, _cikFlagged: true } : {}),
    email:        normalize.email(lead.email || ''),
    phone:        normalize.phone(lead.phone || ''),
    title:        (lead.title || '').trim(),
    company:      (lead.company || '').trim(),
    city:         (lead.city || '').trim(),
    state:        normalize.state(lead.state || ''),
    ...(lead.zip ? { zip: String(lead.zip).trim() } : {}),
    ...(lead.propertyAddress ? { propertyAddress: String(lead.propertyAddress).trim() } : {}),
    ...(lead.homeValue ? { homeValue: Number(lead.homeValue) || null } : {}),
    ...(lead.coOwner ? { coOwner: String(lead.coOwner).trim() } : {}),
    ...(lead.propertyPid ? { propertyPid: String(lead.propertyPid).trim() } : {}),
    ...(Number.isFinite(Number(lead.lat)) && Number.isFinite(Number(lead.lng)) && (Number(lead.lat) !== 0 || Number(lead.lng) !== 0)
      ? { lat: Number(lead.lat), lng: Number(lead.lng) }
      : {}),
    estimatedAUM: lead.estimatedAUM || null,
    niche:        (lead.niche || '').trim(),
    nicheId:      (lead.nicheId || '').trim(),
    vertical:     verticalMeta.vertical,
    verticals:    verticalMeta.verticals,
    ...(verticalMeta.reNicheId ? { reNicheId: verticalMeta.reNicheId } : {}),
    ...(verticalMeta.dealSide ? { dealSide: verticalMeta.dealSide } : {}),
    signals:      lead.signals || {},
    reasonCodes:  lead.reasonCodes || [],
    fitScore:     lead.fitScore || null,
    timingScore:  lead.timingScore || null,
    source, rawPayload: lead,
    ownershipStatus: 'unassigned',
    currentOwnerUid: null, currentOwnerSince: null,
    masterContactId: null, identityTier: null,
    ingestedAt: now, updatedAt: now,
  };

  if (!masterLead.email && !masterLead.phone && lead.autoEnrich !== false) {
    try {
      const enr = await enrichLeadRecord(masterLead);
      if (enr.updated && enr.patch) {
        if (enr.fields?.email) masterLead.email = normalize.email(enr.fields.email);
        if (enr.fields?.phone) masterLead.phone = enr.fields.phone;
        if (enr.fields?.linkedInUrl) masterLead.linkedInUrl = enr.fields.linkedInUrl;
        if (!masterLead.title && enr.fields?.title) masterLead.title = enr.fields.title;
        if (!masterLead.company && enr.fields?.company) masterLead.company = enr.fields.company;
        masterLead.enrichmentStatus = 'enriched';
        masterLead.enrichedAt = now;
        masterLead.enrichmentSources = enr.patch.enrichmentSources || [];
      }
    } catch (enrErr) {
      functions.logger.warn('[IngestEnrich] Non-fatal enrichment warning:', enrErr.message);
    }
  }

  return masterLead;
}

async function log(event, payload) {
  await db.collection('routing_logs').add({
    event,
    ...payload,
    agentId:   payload.agentId || 'RoutingOrchestrator_v1',
    timestamp: new Date().toISOString(),
  });
}

// ============================================================
// AGENT 1: onLeadIngested — HTTP endpoint
// POST https://{region}-theaumengine.cloudfunctions.net/onLeadIngested
// Body: { lead: {...}, source: "alfred|csv|manual", apiKey: "..." }
// ============================================================
exports.onLeadIngested = onRequest({ cors: true }, async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed — use POST' });
  }

  // Auth guard
  const expectedKey = process.env.AUM_INGEST_API_KEY;
  if (expectedKey && req.body.apiKey !== expectedKey) {
    return res.status(403).json({ error: 'Invalid API key' });
  }

  const { lead, source = 'api' } = req.body;
  if (!lead) return res.status(400).json({ error: 'Missing lead payload' });

  try {
    // Idempotency key
    let idempotencyKey;
    try { idempotencyKey = computeIdempotencyKey(lead); }
    catch(e) { return res.status(400).json({ error: e.message }); }

    // Check for duplicate in routing_queue
    const existing = await db.collection('routing_queue')
      .where('idempotencyKey', '==', idempotencyKey)
      .where('status', 'in', ['pending', 'processing', 'assigned'])
      .limit(1).get();

    if (!existing.empty) {
      return res.status(200).json({
        status: 'skipped',
        reason: 'duplicate_in_queue',
        idempotencyKey,
        existingQueueId: existing.docs[0].id,
      });
    }

    // Write master_lead
    const now = new Date().toISOString();
    // C41 Track 3: sanitize CIK identifiers before writing to master_leads
    const sanitized = sanitizeCIK(lead.firstName, lead.lastName);
    const masterLead = await buildMasterLeadDoc({
      lead,
      idempotencyKey,
      sanitized,
      source,
      now,
    });
    const masterRef = await db.collection('master_leads').add(masterLead);

    // Write routing_queue item
    const queueRef = await db.collection('routing_queue').add({
      masterLeadId: masterRef.id,
      idempotencyKey, source,
      status: 'pending', priority: 50,
      attempts: 0, lockedBy: null, lockedUntil: null,
      createdAt: now, updatedAt: now,
    });

    await log('lead_ingested', {
      masterLeadId: masterRef.id,
      queueItemId:  queueRef.id,
      idempotencyKey, source,
      agentId: 'onLeadIngested_v1',
      detail: `Ingested via HTTP from ${source}`,
    });

    return res.status(201).json({
      status: 'queued',
      masterLeadId: masterRef.id,
      queueItemId:  queueRef.id,
      idempotencyKey,
    });

  } catch(e) {
    console.error('[onLeadIngested] Error:', e);
    return res.status(500).json({ error: 'Internal error — see function logs' });
  }
});

// ============================================================
// AGENT 2: processRoutingQueue — runs every 5 minutes
// Picks up to 10 pending queue items and runs the full
// ownership → eligibility → scoring → assignment pipeline.
// ============================================================
exports.processRoutingQueue = onSchedule('every 5 minutes', async (event) => {
    console.info('[RoutingQueue] Tick — scanning pending items…');

    const snap = await db.collection('routing_queue')
      .where('status', '==', 'pending')
      .orderBy('createdAt')
      .limit(10)
      .get();

    if (snap.empty) {
      console.info('[RoutingQueue] No pending items.');
      return;
    }

    for (const queueDoc of snap.docs) {
      await processQueueItem(queueDoc);
    }
  });

// ── Sub-pipeline for a single queue item ───────────────────
async function processQueueItem(queueDoc) {
  const q    = queueDoc.data();
  const qRef = queueDoc.ref;

  // Lock the item (prevent duplicate processing)
  const lockUntil = new Date(Date.now() + 2 * 60 * 1000).toISOString();
  await qRef.update({
    status: 'processing', lockedBy: 'RoutingOrchestrator',
    lockedUntil: lockUntil, attempts: (q.attempts || 0) + 1,
    updatedAt: new Date().toISOString(),
  });

  try {
    const leadSnap = await db.collection('master_leads').doc(q.masterLeadId).get();
    if (!leadSnap.exists) {
      await qRef.update({ status: 'failed', updatedAt: new Date().toISOString() });
      return;
    }
    const lead = leadSnap.data();

    // ── Step A: checkOwnership ──────────────────────────
    const ownership = await checkOwnership(lead, q.masterLeadId);
    if (ownership.alreadyOwned) {
      await qRef.update({ status: 'assigned', updatedAt: new Date().toISOString() });
      await log('ownership_exists', {
        masterLeadId: q.masterLeadId,
        ownerUid: ownership.ownerUid,
        agentId: 'checkOwnership_v1',
        detail: 'Lead already assigned — skipping.',
      });
      return;
    }

    // ── Step B: runEligibility ──────────────────────────
    const eligibleAdvisors = await runEligibility(lead);
    if (!eligibleAdvisors.length) {
      await qRef.update({ status: 'failed', updatedAt: new Date().toISOString() });
      await log('eligibility_empty', {
        masterLeadId: q.masterLeadId,
        agentId: 'runEligibility_v1',
        detail: 'No eligible advisors found for this lead.',
      });
      return;
    }

    // ── Step C: runScoring ──────────────────────────────
    const scored = await runScoring(lead, eligibleAdvisors);
    const winner = scored[0]; // Highest score wins

    // ── Step D: finalizeAssignment ──────────────────────
    await finalizeAssignment(lead, q.masterLeadId, winner, qRef);

  } catch(e) {
    console.error('[processQueueItem] Error:', e);
    await qRef.update({
      status: 'failed',
      lastError: e.message,
      updatedAt: new Date().toISOString(),
    });
  }
}

// ── checkOwnership ──────────────────────────────────────────
async function checkOwnership(lead, masterLeadId) {
  // Check lead_assignments for an active assignment of this lead
  const snap = await db.collection('lead_assignments')
    .where('masterLeadId', '==', masterLeadId)
    .where('ownershipStatus', 'in', ['active', 'pending'])
    .limit(1).get();

  if (!snap.empty) {
    return { alreadyOwned: true, ownerUid: snap.docs[0].data().ownerUid };
  }
  return { alreadyOwned: false };
}

// ── runEligibility ──────────────────────────────────────────
// Reads from advisor_pool (flat collection, fully indexed — no
// collectionGroup query needed). Filters on: eligibility flag,
// niche match, licensed state, and combined lead cap.
async function runEligibility(lead) {
  const poolSnap = await db.collection('advisor_pool')
    .where('eligibleForRouting', '==', true)
    .get();

  const eligible = [];
  const leadState = (lead.state || '').toUpperCase();
  const leadNiches = [lead.nicheId, lead.reNicheId]
    .filter(Boolean)
    .map(n => String(n).toLowerCase());
  const leadVerticals = (
    Array.isArray(lead.verticals) && lead.verticals.length
      ? lead.verticals
      : [lead.vertical || 'financial_advisor']
  ).map(v => String(v).toLowerCase());
  const leadAUM   = parseAUM(lead.estimatedAUM);

  for (const doc of poolSnap.docs) {
    const ap  = doc.data();
    const uid = doc.id; // advisor_pool/{uid}

    // Gate 0: Vertical match — existing FA advisors without vertical default to 'financial_advisor'
    const advisorVertical = (ap.vertical || 'financial_advisor').toLowerCase();
    if (!leadVerticals.includes(advisorVertical)) continue;

    // Gate 1: Niche match — advisor must serve at least one of lead's niches (or 'all')
    const nicheIds = (ap.nicheIds || []).map(n => n.toLowerCase());
    if (
      leadNiches.length > 0 &&
      nicheIds.length > 0 &&
      !nicheIds.includes('all') &&
      !leadNiches.some(ln => nicheIds.includes(ln))
    ) continue;

    // Gate 2: Licensed state match (skip gate if licensedStates not set)
    const licensedStates = ap.licensedStates || [];
    if (licensedStates.length > 0 && !licensedStates.includes(leadState)) continue;

    // Gate 3: Combined lead cap — count BOTH lead_assignments + al_assignments
    const cap       = ap.activeLeadCap || 25;
    const capPolicy = (ap.capPolicy || 'hard').toLowerCase(); // 'hard' | 'soft'
    const [legacySnap, alSnap] = await Promise.all([
      db.collection('lead_assignments')
        .where('ownerUid', '==', uid)
        .where('ownershipStatus', '==', 'active')
        .get(),
      db.collection('al_assignments')
        .where('advisorUid', '==', uid)
        .where('status', 'in', ['New', 'active', 'Contacted', 'In Progress'])
        .get(),
    ]);
    const totalActive = legacySnap.size + alSnap.size;

    // Hard cap: strict block at >= cap
    // Soft cap: allow exactly 1 overflow (totalActive === cap is OK; cap+1 is blocked)
    const effectiveCap = capPolicy === 'soft' ? cap + 1 : cap;
    if (totalActive >= effectiveCap) {
      console.info(`[Eligibility] ${uid} at cap (${totalActive}/${cap}, policy:${capPolicy}) — skipping`);
      continue;
    }

    // Log a warning when routing into a soft-cap overflow slot
    if (capPolicy === 'soft' && totalActive >= cap) {
      console.warn(`[Eligibility] ${uid} entering soft-cap overflow slot (${totalActive}/${cap}) — routing allowed with warning`);
      await log('cap_overflow_warning', {
        ownerUid:    uid,
        firmName:    ap.firmName || uid,
        totalActive, cap,
        capPolicy:   'soft',
        agentId:     'runEligibility_v1',
        detail:      `Soft-cap overflow: ${totalActive}/${cap} — routing 1 extra lead`,
      });
    }

    // Gate 4: AUM band match (soft)
    const bandOK = checkAUMBand(leadAUM, ap.targetAUMBands || []);

    eligible.push({ uid, profile: ap, activeCount: totalActive, bandOK });
  }

  return eligible;
}

// ── runScoring ──────────────────────────────────────────────
// Applies the weighted routing policy to score each eligible advisor.
// Weights come from routing_policies/default_v1.
async function runScoring(lead, advisors) {
  // Load routing policy
  const policySnap = await db.collection('routing_policies').doc('default_v1').get();
  const weights    = policySnap.exists
    ? policySnap.data().weights
    : { nicheMatch: 0.40, geographyMatch: 0.20, aumBandMatch: 0.20, capacityHeadroom: 0.10, fairness: 0.10 };

  const scored = advisors.map(({ uid, profile, activeCount, bandOK }) => {
    const cap = profile.activeLeadCap || 25;

    // Component scores (0–1)
    const nicheScore     = scoreNicheMatch(lead, profile);
    const geoScore       = scoreGeoMatch(lead, profile);
    const aumScore       = bandOK ? 1.0 : 0.4;
    const capacityScore  = Math.max(0, 1 - activeCount / cap);
    const fairnessScore  = capacityScore; // Simplified: lower load = more fair

    const total =
      nicheScore    * weights.nicheMatch +
      geoScore      * weights.geographyMatch +
      aumScore      * weights.aumBandMatch +
      capacityScore * weights.capacityHeadroom +
      fairnessScore * weights.fairness;

    return { uid, profile, score: Math.round(total * 100), activeCount };
  });

  return scored.sort((a, b) => b.score - a.score);
}

// ── Scoring sub-functions ───────────────────────────────────
function scoreNicheMatch(lead, profile) {
  // Exact match on primary nicheId or secondary reNicheId = 1.0, else 0.1.
  const leadNiches = [lead.nicheId, lead.reNicheId]
    .filter(Boolean)
    .map(n => String(n).toLowerCase());
  const advisorNiches = (profile.nicheIds || []).map(n => n.toLowerCase());
  if (leadNiches.length === 0 || advisorNiches.length === 0) return 0.5;
  if (advisorNiches.includes('all')) return 1.0;
  return leadNiches.some(ln => advisorNiches.includes(ln)) ? 1.0 : 0.1;
}

function scoreGeoMatch(lead, profile) {
  const leadState = (lead.state || '').toUpperCase();
  if (!profile.licensedStates || !profile.licensedStates.length) return 0.5;
  return profile.licensedStates.includes(leadState) ? 1.0 : 0.0;
}

function parseAUM(str) {
  if (!str) return 0;
  const s = str.toUpperCase().replace(/[^0-9MKB\.]/g,'');
  if (s.includes('M')) return parseFloat(s) * 1_000_000;
  if (s.includes('K')) return parseFloat(s) * 1_000;
  if (s.includes('B')) return parseFloat(s) * 1_000_000_000;
  return parseFloat(s) || 0;
}

function checkAUMBand(aum, bands) {
  if (!bands || !bands.length) return true;
  return bands.some(band => {
    if (band === '<500k')   return aum > 0 && aum < 500_000;
    if (band === '500k-1m') return aum >= 500_000 && aum < 1_000_000;
    if (band === '1m-5m')   return aum >= 1_000_000 && aum < 5_000_000;
    if (band === '5m+')     return aum >= 5_000_000;
    return false;
  });
}

// ── finalizeAssignment ──────────────────────────────────────
async function finalizeAssignment(lead, masterLeadId, winner, queueRef) {
  const now = new Date().toISOString();
  const sla = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(); // 30 days

  const batch = db.batch();

  // 1. Write lead_assignment (source of truth)
  const assignRef = db.collection('lead_assignments').doc();
  batch.set(assignRef, {
    masterLeadId,
    masterContactId: lead.masterContactId || null,
    ownerUid:        winner.uid,
    assignedAt:      now,
    ownershipStatus: 'active',
    status:          'new',
    fitScore:        lead.fitScore || null,
    timingScore:     lead.timingScore || null,
    priorityScore:   winner.score,
    slaDeadline:     sla,
    releasedAt:      null,
    releasedReason:  null,
    previousOwners:  [],
    assignedBy:      'RoutingOrchestrator_v1',
    ...(lead.vertical ? { vertical: lead.vertical } : {}),
    ...(lead.reNicheId ? { reNicheId: lead.reNicheId } : {}),
    createdAt:       now,
    updatedAt:       now,
  });

  // 2. Update routing_queue item → assigned
  queueRef && batch.update(queueRef, {
    status: 'assigned',
    assignedTo: winner.uid,
    assignedAt: now,
    updatedAt:  now,
  });

  // 3. Update master_lead → ownershipStatus
  batch.update(db.collection('master_leads').doc(masterLeadId), {
    ownershipStatus:   'assigned',
    currentOwnerUid:   winner.uid,
    currentOwnerSince: now,
    updatedAt:         now,
  });

  await batch.commit();

  await log('lead_assigned', {
    masterLeadId, assignmentId: assignRef.id,
    ownerUid:    winner.uid,
    routingScore: winner.score,
    agentId:     'finalizeAssignment_v1',
    detail:      `Assigned to ${winner.uid} with score ${winner.score}`,
  });

  functions.logger.info(`[Assignment] ✅ ${lead.firstName} ${lead.lastName} → ${winner.uid} (score: ${winner.score})`);
}

// ============================================================
// AGENT 3: runGovernance — daily SLA + stale audit
// ============================================================
// Checks BOTH lead_assignments and al_assignments for stale leads.
// Reads slaWindowDays from routing_policies/default_v1 (default: 7).
// Writes a governance_flags doc per stale lead so Admin Dashboard
// can surface them without a separate query.
exports.runGovernance = onSchedule('every 24 hours', async (event) => {
    console.info('[Governance] Daily audit starting…');
    const now = new Date().toISOString();
    let flagged = 0;

    // Load policy doc — SLA window + cap warning threshold
    const policySnap = await db.collection('routing_policies').doc('default_v1').get();
    const policy         = policySnap.exists ? policySnap.data() : {};
    const slaWindowDays  = policy.slaWindowDays  || 7;
    const capWarningPct  = policy.capWarningPct  || 0.90; // default: warn at 90% capacity
    const slaThreshold   = new Date(Date.now() - slaWindowDays * 24 * 60 * 60 * 1000).toISOString();
    console.info(`[Governance] SLA window: ${slaWindowDays}d | Cap warning: ${Math.round(capWarningPct*100)}%`);

    // ── Track 1: SLA breach audit (lead_assignments only — Sprint 4 unified) ─────
    const laBreached = await db.collection('lead_assignments')
      .where('ownershipStatus', '==', 'active')
      .where('slaDeadline', '<', now)
      .get();

    for (const doc of laBreached.docs) {
      const a = doc.data();
      await _flagStale({
        collection: 'lead_assignments', docId: doc.id,
        masterLeadId: a.masterLeadId, ownerUid: a.ownerUid,
        assignedAt: a.assignedAt, status: a.advisorStatus || a.status,
        slaWindowDays, now,
      });
      flagged++;
    }
    console.info(`[Governance] SLA breaches: ${laBreached.size}`);

    // ── Track 2: Cap-warning sweep (P2) ────────────────────────────────
    // For each advisor, count active lead_assignments and compare against
    // (cap * capWarningPct). Soft-cap advisors use a slightly lower threshold
    // (capWarningPct - 0.05) because they already have a 1-lead buffer.
    let capWarnings = 0;
    const poolSnap = await db.collection('advisor_pool')
      .where('eligibleForRouting', '==', true)
      .get();

    for (const poolDoc of poolSnap.docs) {
      const ap        = poolDoc.data();
      const uid       = poolDoc.id;
      const cap       = ap.activeLeadCap || 25;
      const capPolicy = (ap.capPolicy || 'hard').toLowerCase();
      // Soft-cap advisors already have a 1-lead grace slot — warn slightly earlier
      const threshold = capPolicy === 'soft'
        ? Math.max(0, capWarningPct - 0.05)
        : capWarningPct;
      const warnAt = Math.floor(cap * threshold); // e.g. 90% of 30 = 27

      const activeSnap = await db.collection('lead_assignments')
        .where('ownerUid', '==', uid)
        .where('ownershipStatus', '==', 'active')
        .get();
      const totalActive = activeSnap.size;

      const flagId = `cap_warning_${uid}`;

      if (totalActive >= warnAt) {
        // ━ Write / refresh cap-warning flag ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
        const existingFlag = await db.collection('governance_flags').doc(flagId).get();
        if (existingFlag.exists && !existingFlag.data().resolvedAt) {
          // Already active — refresh the count only (don't duplicate)
          await db.collection('governance_flags').doc(flagId).update({
            totalActive, cap, warnAt, capWarningPct: threshold,
            updatedAt: now,
          });
        } else {
          // New or previously resolved — (re)write
          await db.collection('governance_flags').doc(flagId).set({
            reason:         'approaching_cap',
            ownerUid:       uid,
            firmName:       ap.firmName || uid,
            cap,
            capPolicy,
            capWarningPct:  threshold,
            warnAt,
            totalActive,
            pctFull:        Math.round((totalActive / cap) * 100),
            flaggedAt:      now,
            updatedAt:      now,
            resolvedAt:     null,
            resolvedBy:     null,
            resolution:     null,
            sourceCollection: 'lead_assignments',
          });
          await log('cap_warning_flagged', {
            ownerUid: uid,
            firmName: ap.firmName || uid,
            totalActive, cap, warnAt, capPolicy,
            agentId: 'runGovernance_v1',
            detail: `Cap warning: ${totalActive}/${cap} (${Math.round(totalActive/cap*100)}%) — policy:${capPolicy}`,
          });
          capWarnings++;
        }
      } else {
        // ━ Auto-resolve stale cap-warning if advisor dropped below threshold ━━
        const existingFlag = await db.collection('governance_flags').doc(flagId).get();
        if (existingFlag.exists && !existingFlag.data().resolvedAt) {
          await db.collection('governance_flags').doc(flagId).update({
            resolvedAt:  now,
            resolvedBy:  'runGovernance_v1',
            resolution:  'cap_dropped_below_threshold',
            totalActive, // final count at resolution
            updatedAt:   now,
          });
          console.info(`[Governance] Auto-resolved cap warning for ${uid} (${totalActive}/${cap})`);
        }
      }
    }

    console.info(`[Governance] Cap warnings raised: ${capWarnings}`);
    console.info(`[Governance] ✅ Total SLA flags: ${flagged} | Cap warnings: ${capWarnings}`);
  });


// Helper: write a governance_flags doc (idempotent by docId)
async function _flagStale({ collection, docId, masterLeadId, ownerUid, assignedAt, status, slaWindowDays, now }) {
  const flagId = `${collection}_${docId}`;
  const existing = await db.collection('governance_flags').doc(flagId).get();
  if (existing.exists) return; // already flagged

  await db.collection('governance_flags').doc(flagId).set({
    sourceCollection: collection,
    sourceDocId:      docId,
    masterLeadId:     masterLeadId || null,
    ownerUid:         ownerUid     || null,
    assignedAt:       assignedAt   || null,
    lastStatus:       status       || null,
    reason:           'sla_breach',
    slaWindowDays,
    flaggedAt:        now,
    resolvedAt:       null,
    resolution:       null,
  });

  await log('sla_breach_flagged', {
    masterLeadId: masterLeadId || null,
    assignmentId: docId,
    ownerUid:     ownerUid    || null,
    agentId:      'runGovernance_v1',
    detail:       `SLA breached (${slaWindowDays}d) in ${collection}/${docId}`,
  });
}


// ============================================================
// AGENT 4: Alfred Miner HTTP endpoint
// POST /alfredIngest — identical to onLeadIngested but
// authenticated with Alfred's dedicated API key header.
// Alfred drops a batch of leads; each is processed individually.
// ============================================================
exports.alfredIngest = onRequest({ cors: false }, async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const alfredKey = process.env.AUM_ALFRED_API_KEY;
  if (alfredKey && req.headers['x-alfred-key'] !== alfredKey) {
    return res.status(403).json({ error: 'Unauthorized' });
  }

  const leads = Array.isArray(req.body) ? req.body : [req.body];
  const results = [];

  for (const lead of leads) {
    try {
      const key = computeIdempotencyKey(lead);
      const existing = await db.collection('routing_queue')
        .where('idempotencyKey', '==', key)
        .where('status', 'in', ['pending','processing','assigned'])
        .limit(1).get();

      if (!existing.empty) {
        results.push({ status: 'skipped', idempotencyKey: key });
        continue;
      }

      const now      = new Date().toISOString();
      // C41 Track 3: sanitize CIK identifiers
      const sanitized = sanitizeCIK(lead.firstName, lead.lastName);
      const masterDoc = await buildMasterLeadDoc({
        lead,
        idempotencyKey: key,
        sanitized,
        source: 'alfred',
        now,
      });
      const masterRef = await db.collection('master_leads').add(masterDoc);
      const qRef = await db.collection('routing_queue').add({
        masterLeadId: masterRef.id, idempotencyKey: key,
        source: 'alfred', status: 'pending', priority: 60,
        attempts: 0, lockedBy: null, lockedUntil: null,
        createdAt: now, updatedAt: now,
      });
      results.push({ status: 'queued', masterLeadId: masterRef.id, queueItemId: qRef.id, idempotencyKey: key });
    } catch(e) {
      results.push({ status: 'error', reason: e.message });
    }
  }

  const summary = {
    total:   leads.length,
    queued:  results.filter(r => r.status === 'queued').length,
    skipped: results.filter(r => r.status === 'skipped').length,
    errors:  results.filter(r => r.status === 'error').length,
    results,
  };

  return res.status(207).json(summary);
});

// ============================================================
// AGENT 5: sendDailyDigest — 7:00 AM CT daily advisor email
// Schedule: '0 12 * * *' = noon UTC = 7:00 AM Central Time
//
// Reads funnel_events from last 24h, groups by advisorUid,
// fetches advisor email from Firebase Auth, sends HTML digest
// via Resend API (env: RESEND_API_KEY).
//
// Logs outcome to routing_logs collection.
// ============================================================
const { Resend } = require('resend');

exports.sendDailyDigest = onSchedule('0 12 * * *', async (event) => {
  console.info('[DigestCron] ⏰ Daily digest starting…');

  // Validate Resend API key before doing any Firestore work
  const resendKey = process.env.RESEND_API_KEY;
  if (!resendKey) {
    console.error('[DigestCron] ❌ RESEND_API_KEY not set — aborting.');
    return;
  }
  const resend = new Resend(resendKey);

  // Pull all funnel events from the last 24 hours
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const eventsSnap = await db.collection('funnel_events')
    .where('ts', '>=', since)
    .get();

  if (eventsSnap.empty) {
    console.info('[DigestCron] No events in last 24h — skipping send.');
    return;
  }

  // Group events by advisorUid
  const byAdvisor = {};
  eventsSnap.docs.forEach(doc => {
    const e = doc.data();
    const uid = e.advisorUid;
    if (!uid || uid === 'anonymous') return;
    if (!byAdvisor[uid]) byAdvisor[uid] = [];
    byAdvisor[uid].push(e);
  });

  const uids = Object.keys(byAdvisor);
  console.info(`[DigestCron] Found activity for ${uids.length} advisor(s)`);

  const now     = new Date();
  const dateStr = now.toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
  });

  let sent = 0, failed = 0;

  for (const uid of uids) {
    const events = byAdvisor[uid];
    try {
      const [userRecord, poolSnap] = await Promise.all([
        admin.auth().getUser(uid),
        db.collection('advisor_pool').doc(uid).get(),
      ]);
      const email = userRecord.email;
      if (!email) { console.warn(`[DigestCron] No email for uid ${uid} — skip`); continue; }
      const name     = userRecord.displayName || email.split('@')[0];
      const poolData = poolSnap.exists ? poolSnap.data() : {};
      const digest   = buildDigestContent(name, dateStr, events, poolData);

      await resend.emails.send({
        from:    `${digest.brand.fromName} <hello@theaumengine.com>`,
        to:      email,
        subject: digest.subject,
        text:    digest.text,
        html:    digest.html,
      });

      sent++;
      console.info(`[DigestCron] ✅ Sent ${digest.brand.brandName} digest to ${email} (${digest.stats.outreachSent} sent, ${digest.stats.meetingsBooked} booked)`);

    } catch (e) {
      failed++;
      console.error(`[DigestCron] ❌ Failed for uid ${uid}:`, e.message);
    }
  }

  // Audit log
  await db.collection('routing_logs').add({
    event:         'daily_digest_sent',
    agentId:       'sendDailyDigest_v2',
    advisorCount:  uids.length,
    sent,
    failed,
    since,
    timestamp:     now.toISOString(),
  });

  console.info(`[DigestCron] 🏁 Done — Sent: ${sent} | Failed: ${failed}`);
});


// ============================================================
// AGENT 6: getLeadsByIds — Batched master_leads gateway (C41)
// onCall (authenticated callable) — replaces direct client
// Firestore reads of master_leads collection.
//
// CLIENT USAGE (db.js):
//   const fn = firebase.functions().httpsCallable('getLeadsByIds');
//   const { data } = await fn({ ids: ['abc123', 'def456', ...] });
//   // data.leads = array of master_lead objects (only owned ones)
//
// SECURITY MODEL:
//   1. Caller must be authenticated (Firebase Auth enforced by onCall)
//   2. For each masterLeadId, verify active lead_assignment exists
//      where ownerUid == caller.uid  (or caller is operator)
//   3. Return only verified leads — no data for unowned IDs
//   4. Firestore rule for master_leads is now: allow read: if false
//      (all reads go through this function)
//
// OPERATOR BYPASS:
//   kosal@fin-tegration.com skips assignment check — gets all docs.
// ============================================================
exports.getLeadsByIds = onCall({ enforceAppCheck: false }, async (req) => {
  if (!req.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
  }

  const callerUid   = req.auth.uid;
  const callerEmail = req.auth.token.email || '';
  const isOperator  = ['kosal@fin-tegration.com', 'kprum1@gmail.com', 'kerby@kerbyandcristina.com'].includes(callerEmail.toLowerCase());

  const { ids, advisorMode, vertical } = req.data || {};
  const requestedVertical = typeof vertical === 'string' ? vertical.trim().toLowerCase() : '';

  // ── ADVISOR MODE: no ids needed — CF loads everything server-side ──────
  // Called with { advisorMode: true } from db.js Step 1+2 combined.
  // Admin SDK bypasses ALL Firestore rules and index requirements.
  // This is the reliable path for all non-operator advisors.
  if (advisorMode || !Array.isArray(ids) || ids.length === 0) {
    const uid = callerUid; // always scoped to the authenticated caller

    // Step A: get all active assignments for this advisor (Admin SDK — no rules/indexes needed)
    const assignSnap = await db.collection('lead_assignments')
      .where('ownerUid', '==', uid)
      .where('ownershipStatus', 'in', ['active', 'pending'])
      .limit(1000)
      .get();

    // Operator view: if operator has < 10 direct assignments, load up to 1,000 leads
    if (isOperator && assignSnap.size < 10) {
      let rawDocs;
      if (requestedVertical === 'real_estate') {
        const [phoneSnap, emailSnap, baseSnap] = await Promise.all([
          db.collection('master_leads')
            .where('vertical', '==', 'real_estate')
            .where('phone', '>', '')
            .limit(800)
            .get()
            .catch(() => ({ docs: [] })),
          db.collection('master_leads')
            .where('vertical', '==', 'real_estate')
            .where('email', '>', '')
            .limit(200)
            .get()
            .catch(() => ({ docs: [] })),
          db.collection('master_leads')
            .where('vertical', '==', 'real_estate')
            .limit(1000)
            .get(),
        ]);
        const byId = new Map();
        for (const snap of [phoneSnap, emailSnap, baseSnap]) {
          for (const d of snap.docs) {
            if (!byId.has(d.id)) byId.set(d.id, { id: d.id, ...d.data() });
          }
        }
        // Sort enriched + direct-contact records first, then highest property value
        rawDocs = [...byId.values()]
          .sort((a, b) => {
            const rankA = (a.email && a.phone ? 4 : (a.email || a.phone ? 2 : 0)) + (a.enrichmentStatus === 'enriched' ? 1 : 0);
            const rankB = (b.email && b.phone ? 4 : (b.email || b.phone ? 2 : 0)) + (b.enrichmentStatus === 'enriched' ? 1 : 0);
            if (rankB !== rankA) return rankB - rankA;
            return Number(b.homeValue || 0) - Number(a.homeValue || 0);
          })
          .slice(0, 1000);
      } else {
        const opSnap = await db.collection('master_leads')
          .where('enrichmentStatus', '==', 'enriched')
          .limit(1000)
          .get();
        rawDocs = opSnap.docs.map(d => ({ id: d.id, ...d.data() }));
      }
      const opLeads = [];
      const opAssignments = [];
      rawDocs.forEach(data => {
        if (!data.firstName && !data.fullName && !data.company && !data.firmName) return;
        opLeads.push(data);
        opAssignments.push({
          assignmentId: data.id,
          masterLeadId: data.id,
          ownerUid: uid,
          ownershipStatus: 'active',
          status: data.status || 'New',
          priorityScore: data.priorityScore || data.fitScore || 75,
          ...(data.vertical ? { vertical: data.vertical } : {}),
          ...(data.verticals ? { verticals: data.verticals } : {}),
          ...(data.reNicheId ? { reNicheId: data.reNicheId } : {}),
          ...(data.dealSide ? { dealSide: data.dealSide } : {}),
          ...(data.coOwner ? { coOwner: data.coOwner } : {}),
          ...(data.propertyPid ? { propertyPid: data.propertyPid } : {}),
        });
      });
      return {
        leads:        opLeads,
        assignments:  opAssignments,
        advisorMode:  true,
        operatorView: true,
        count:        opLeads.length,
      };
    }

    if (assignSnap.empty) {
      return { leads: [], assignments: [], advisorMode: true, count: 0 };
    }

    // Build assignment map: masterLeadId → assignment doc
    const assignments = [];
    const masterLeadIds = [];
    assignSnap.docs.forEach(d => {
      const a = { assignmentId: d.id, ...d.data() };
      assignments.push(a);
      if (a.masterLeadId) masterLeadIds.push(a.masterLeadId);
    });

    // Step B: fetch all master_leads in parallel (Admin SDK — no rules)
    const CHUNK = 200;
    const chunks = [];
    for (let i = 0; i < masterLeadIds.length; i += CHUNK) chunks.push(masterLeadIds.slice(i, i + CHUNK));

    const allLeads = {};
    for (const chunk of chunks) {
      const fetches = chunk.map(id =>
        db.collection('master_leads').doc(id).get()
          .then(snap => snap.exists ? { id: snap.id, ...snap.data() } : null)
          .catch(() => null)
      );
      const results = await Promise.all(fetches);
      results.filter(Boolean).forEach(l => { allLeads[l.id] = l; });
    }

    return {
      leads:       Object.values(allLeads),
      assignments: assignments,
      advisorMode: true,
      count:       assignSnap.size,
    };
  }

  // ── STANDARD MODE: caller provides specific IDs ────────────────────────
  const MAX_IDS = 200;
  const safeIds = ids.slice(0, MAX_IDS);

  // Operator fast path
  if (isOperator) {
    const fetches = safeIds.map(id =>
      db.collection('master_leads').doc(id).get()
        .then(snap => snap.exists ? { id: snap.id, ...snap.data() } : null)
        .catch(() => null)
    );
    const results = await Promise.all(fetches);
    return { leads: results.filter(Boolean), operator: true };
  }

  // Advisor standard path — verify ownership
  const assignSnap = await db.collection('lead_assignments')
    .where('ownerUid', '==', callerUid)
    .where('ownershipStatus', 'in', ['active', 'pending'])
    .limit(500)
    .get();

  const authorizedIds = new Set(
    assignSnap.docs.map(d => d.data().masterLeadId).filter(Boolean)
  );

  const authorizedRequested = safeIds.filter(id => authorizedIds.has(id));
  if (authorizedRequested.length === 0) return { leads: [] };

  const fetches = authorizedRequested.map(id =>
    db.collection('master_leads').doc(id).get()
      .then(snap => snap.exists ? { id: snap.id, ...snap.data() } : null)
      .catch(() => null)
  );

  const results = await Promise.all(fetches);
  return { leads: results.filter(Boolean) };
});



// ============================================================
// AGENT 7: createCheckoutSession — Stripe Payment Checkout
// POST /createCheckoutSession
// Body: { email: "advisor@firm.com" }
//
// Creates a Stripe Checkout session for a one-time $500 payment.
// Returns { url } — the hosted Stripe Checkout page URL.
// The frontend redirects the advisor to this URL.
//
// On success, Stripe redirects to:
//   https://theaumengine.web.app/?payment=success&session_id={CHECKOUT_SESSION_ID}
// The frontend then prompts Google sign-in to activate the account.
// ============================================================
exports.createCheckoutSession = onRequest({ cors: true }, async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeKey || stripeKey === 'sk_test_REPLACE_ME') {
    return res.status(500).json({ error: 'Stripe not configured — set STRIPE_SECRET_KEY in functions/.env' });
  }

  const stripeClient = stripe(stripeKey);
  const { email, app, vertical, firmName, geography, nicheIds, plan } = req.body || {};
  const isClickContacts = app === 'click_contacts' || vertical === 'real_estate';
  const baseUrl         = isClickContacts ? 'https://click-contacts.web.app' : 'https://theaumengine.web.app';
  const resolvedVert    = vertical || (isClickContacts ? 'real_estate' : 'financial_advisor');
  const resolvedPlan    = String(plan || '').trim().toLowerCase() === 'team' ? 'team' : 'solo';

  const configuredPriceId = isClickContacts
    ? (resolvedPlan === 'team' ? process.env.STRIPE_PRICE_ID_CC_TEAM : process.env.STRIPE_PRICE_ID_CC_SOLO)
    : null;
  const unitAmountCents = (isClickContacts && resolvedPlan === 'team') ? 125000 : 50000;

  const lineItem = configuredPriceId
    ? { price: configuredPriceId.trim(), quantity: 1 }
    : {
        price_data: {
          currency: 'usd',
          unit_amount: unitAmountCents,
          product_data: {
            name: isClickContacts
              ? (resolvedPlan === 'team' ? 'Click Contacts — Team Seat' : 'Click Contacts — Solo Seat')
              : 'The AUM Engine — Founding Cohort Access',
            description: isClickContacts
              ? 'Territory provisioning, Real Estate & Advisor niche targeting, outreach studio, and Click Contracts handoff.'
              : 'One-time setup fee. Includes onboarding, niche configuration, and your first batch of exclusive niche-qualified prospects.',
            ...(!isClickContacts ? { images: ['https://theaumengine.web.app/assets/og-image.png'] } : {}),
          },
        },
        quantity: 1,
      };

  try {
    const session = await stripeClient.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'payment',
      customer_email: email || undefined,
      line_items: [lineItem],
      success_url: `${baseUrl}/?payment=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:  `${baseUrl}/?payment=cancelled`,
      metadata: {
        source:          isClickContacts ? 'click_contacts_checkout' : 'founding_cohort',
        app:             isClickContacts ? 'click_contacts' : 'aum_engine',
        vertical:        resolvedVert,
        plan:            isClickContacts ? resolvedPlan : 'founding_cohort',
        requested_email: email || '',
        firmName:        String(firmName || '').slice(0, 120),
        geography:       String(geography || '').slice(0, 120),
        nicheIds:        Array.isArray(nicheIds) ? nicheIds.join(',').slice(0, 200) : '',
      },
    });

    console.info('[Stripe] Checkout session created:', session.id, 'for', email || 'unknown');
    return res.status(200).json({ url: session.url, sessionId: session.id });

  } catch (e) {
    console.error('[Stripe] createCheckoutSession error:', e.message);
    return res.status(500).json({ error: e.message });
  }
});


// ============================================================
// AGENT 8: stripeWebhook — Stripe Payment Event Handler
// POST /stripeWebhook
//
// Stripe calls this endpoint when a payment event occurs.
// We verify the Stripe-Signature header (HMAC) to prevent spoofing.
//
// On checkout.session.completed:
//   1. Extract customer email from the session
//   2. Check if they're already in advisor_pool (idempotent)
//   3. Write a provisional advisor_pool doc keyed by email (pending_gmail)
//   4. When they sign in with that Gmail, auth.js promotes them to active
//
// Set webhook in Stripe Dashboard → Developers → Webhooks:
//   Endpoint URL: https://us-central1-theaumengine.cloudfunctions.net/stripeWebhook
//   Events to listen for: checkout.session.completed
//   Copy the "Signing secret" → paste into functions/.env as STRIPE_WEBHOOK_SECRET
// ============================================================
exports.stripeWebhook = onRequest({ cors: false, rawBody: true }, async (req, res) => {
  if (req.method !== 'POST') return res.status(405).send('POST only');

  const stripeKey     = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!stripeKey || stripeKey === 'sk_test_REPLACE_ME') {
    return res.status(500).send('Stripe not configured');
  }

  const stripeClient = stripe(stripeKey);
  const sig = req.headers['stripe-signature'];

  let event;
  try {
    // Verify the webhook signature — rejects spoofed requests
    event = stripeClient.webhooks.constructEvent(
      req.rawBody,   // raw Buffer — must NOT be parsed by body-parser
      sig,
      webhookSecret || ''
    );
  } catch (err) {
    console.error('[StripeWebhook] Signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // ── Handle checkout.session.completed ────────────────────
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;

    // Extract customer email (from session or metadata)
    const customerEmail = (session.customer_email || session.metadata?.requested_email || '').toLowerCase().trim();
    const sessionId     = session.id;
    const amountPaid    = session.amount_total;  // in cents

    console.info(`[StripeWebhook] Payment confirmed — ${customerEmail} — $${(amountPaid/100).toFixed(2)} — session:${sessionId}`);

    if (!customerEmail) {
      console.warn('[StripeWebhook] No customer email on session — provisioning skipped');
      return res.status(200).send('OK (no email)');
    }

    try {
      // Check if already provisioned by email (idempotent)
      const existing = await db.collection('advisor_pool_pending')
        .where('email', '==', customerEmail)
        .limit(1).get();

      if (!existing.empty) {
        console.info('[StripeWebhook] Already in advisor_pool_pending:', customerEmail);
        return res.status(200).send('OK (already exists)');
      }

      const now      = new Date().toISOString();
      const meta     = session.metadata || {};
      const metaNicheIds = meta.nicheIds ? String(meta.nicheIds).split(',').map(s => s.trim()).filter(Boolean) : [];

      // Write provisional record to advisor_pool_pending
      // This is keyed by email (not UID) — auth.js matches on first login
      // and promotes to advisor_pool with real UID as the doc ID
      await db.collection('advisor_pool_pending').doc(customerEmail.replace('@', '_at_')).set({
        email:              customerEmail,
        status:             'pending_gmail',
        stripeSessionId:    sessionId,
        amountPaidCents:    amountPaid,
        source:             meta.source || 'stripe_checkout',
        app:                meta.app || 'aum_engine',
        vertical:           meta.vertical || 'financial_advisor',
        cohort:             'Cohort-2-2026',
        nicheIds:           metaNicheIds,
        activeLeadCap:      25,
        calendarCapacity:   8,
        eligibleForRouting: false,
        routingTier:        'standard',
        firmName:           meta.firmName || '',
        geography:          meta.geography || '',
        createdAt:          now,
        updatedAt:          now,
      });

      // Audit log
      await db.collection('routing_logs').add({
        event:       'stripe_payment_received',
        agentId:     'stripeWebhook_v1',
        email:       customerEmail,
        sessionId,
        amountPaid,
        timestamp:   now,
        detail:      `Founding cohort payment received — provisional access created`,
      });

      console.info('[StripeWebhook] ✅ Provisional access created for:', customerEmail);

    } catch (err) {
      console.error('[StripeWebhook] Firestore write error:', err.message);
      // Return 200 so Stripe doesn't retry — we'll re-check logs
      return res.status(200).send('OK (write error logged)');
    }
  }

  return res.status(200).send('OK');
});

const OPERATOR_ALLOWLIST = [
  'kosal@fin-tegration.com',
  'kprum1@gmail.com',
  'kerby@kerbyandcristina.com',
];

function requireOperator(req) {
  if (!req.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
  }
  const callerEmail = (req.auth.token.email || '').toLowerCase();
  if (!OPERATOR_ALLOWLIST.includes(callerEmail)) {
    throw new functions.https.HttpsError('permission-denied', 'Operator access required.');
  }
  return callerEmail;
}

// ═══════════════════════════════════════════════════════════════════════════
// AGENT 9: getAdminDashboardData — Operator Admin Dashboard Gateway (Admin SDK)
// Bypasses client-side Firestore App Check / rules issues for operator accounts.
// ═══════════════════════════════════════════════════════════════════════════
exports.getAdminDashboardData = onCall({ enforceAppCheck: false }, async (req) => {
  requireOperator(req);

  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const [presSnap, poolSnap, evSnap, assignSnap, mlSnap, allAssignSnap, govSnap, econSnap, outcomesSnap] = await Promise.all([
    db.collection('operator_presence').orderBy('lastSeen', 'desc').get().catch(() => ({ docs: [] })),
    db.collection('advisor_pool').get().catch(() => ({ docs: [] })),
    db.collection('funnel_events').where('ts', '>=', since).limit(3000).get().catch(() => ({ docs: [] })),
    db.collection('lead_assignments').where('assignedAt', '>=', since).limit(2000).get().catch(() => ({ docs: [] })),
    db.collection('master_leads').orderBy('ingestedAt', 'desc').limit(500).get().catch(() => ({ docs: [] })),
    db.collection('lead_assignments').limit(5000).get().catch(() => ({ docs: [] })),
    db.collection('governance_flags').orderBy('flaggedAt', 'desc').limit(200).get().catch(() => ({ docs: [] })),
    db.collection('pilot_economics').get().catch(() => ({ docs: [] })),
    db.collection('outreach_outcomes').limit(2000).get().catch(() => ({ docs: [] })),
  ]);

  const ownerMap = {};
  const deliveredByUid = {};
  const bookedAssignByUid = {};
  allAssignSnap.docs.forEach(d => {
    const la = d.data();
    if (la.ownershipStatus === 'released') return;
    if (la.masterLeadId && la.ownerUid) {
      ownerMap[la.masterLeadId] = la.ownerUid;
    }
    if (la.ownerUid) {
      deliveredByUid[la.ownerUid] = (deliveredByUid[la.ownerUid] || 0) + 1;
      if (la.status === 'Booked') {
        bookedAssignByUid[la.ownerUid] = (bookedAssignByUid[la.ownerUid] || 0) + 1;
      }
    }
  });

  const sentEventsByUid = {};
  const replyEventsByUid = {};
  const bookedEventsByUid = {};
  evSnap.docs.forEach(d => {
    const e = d.data();
    const uid = e.advisorUid;
    if (!uid) return;
    if (e.event === 'outreach_sent') sentEventsByUid[uid] = (sentEventsByUid[uid] || 0) + 1;
    else if (e.event === 'reply_logged') replyEventsByUid[uid] = (replyEventsByUid[uid] || 0) + 1;
    else if (e.event === 'meeting_booked') bookedEventsByUid[uid] = (bookedEventsByUid[uid] || 0) + 1;
  });

  const outcomesByUid = {};
  outcomesSnap.docs.forEach(d => {
    const o = d.data();
    if (o.advisorUid) {
      outcomesByUid[o.advisorUid] = (outcomesByUid[o.advisorUid] || 0) + 1;
    }
  });

  const econByUid = {};
  econSnap.docs.forEach(d => {
    econByUid[d.id] = d.data() || {};
  });

  const unitEconomics = poolSnap.docs.map(d => {
    const adv = d.data() || {};
    const uid = d.id;
    const econ = econByUid[uid] || {};
    return {
      uid,
      name: adv.displayName || adv.name || adv.email || uid,
      email: adv.email || '',
      firm: adv.firm || adv.firmName || adv.teamName || '',
      verifiedDelivered: deliveredByUid[uid] || 0,
      outreachSent: Math.max(sentEventsByUid[uid] || 0, outcomesByUid[uid] || 0),
      replies: replyEventsByUid[uid] || 0,
      meetingsBooked: Math.max(bookedAssignByUid[uid] || 0, bookedEventsByUid[uid] || 0),
      meetingsHeld: Math.max(0, Number(econ.meetingsHeld) || 0),
      deliveryHours: Math.max(0, Number(econ.deliveryHours) || 0),
      dataCostUsd: Math.max(0, Number(econ.dataCostUsd) || 0),
      updatedAt: econ.updatedAt || null,
    };
  });

  return {
    presence:        presSnap.docs.map(d => ({ id: d.id, ...d.data() })),
    advisors:        poolSnap.docs.map(d => ({ uid: d.id, ...d.data() })),
    events:          evSnap.docs.map(d => d.data()),
    assigns:         assignSnap.docs.map(d => ({ id: d.id, ...d.data() })),
    masterLeads:     mlSnap.docs.map(d => ({ id: d.id, ownerUid: ownerMap[d.id] || null, ...d.data() })),
    governanceFlags: govSnap.docs.map(d => ({ id: d.id, ...d.data() })),
    unitEconomics,
  };
});

// ═══════════════════════════════════════════════════════════════════════════
// AGENT 11: savePilotEconomics — Operator Pilot Unit-Economics Override
// ═══════════════════════════════════════════════════════════════════════════
exports.savePilotEconomics = onCall({ enforceAppCheck: false }, async (req) => {
  const callerEmail = requireOperator(req);

  const data = req.data || {};
  const uid = typeof data.uid === 'string' ? data.uid.trim() : '';
  if (!uid) {
    throw new functions.https.HttpsError('invalid-argument', 'A valid advisor uid is required.');
  }

  const sanitizeNonNeg = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };

  const deliveryHours = sanitizeNonNeg(data.deliveryHours);
  const dataCostUsd   = sanitizeNonNeg(data.dataCostUsd);
  const meetingsHeld  = Math.round(sanitizeNonNeg(data.meetingsHeld));
  const updatedAt     = new Date().toISOString();

  await db.collection('pilot_economics').doc(uid).set({
    uid,
    deliveryHours,
    dataCostUsd,
    meetingsHeld,
    updatedAt,
    updatedBy: callerEmail,
  }, { merge: true });

  return { ok: true, uid, deliveryHours, dataCostUsd, meetingsHeld, updatedAt };
});

// ═══════════════════════════════════════════════════════════════════════════
// AGENT 10: syncWholesalerPipeline — Cross-Device Wholesaler Pipeline Sync
// ═══════════════════════════════════════════════════════════════════════════
exports.syncWholesalerPipeline = onCall({ enforceAppCheck: false }, async (req) => {
  const callerEmail = requireOperator(req);

  const ref = db.collection('wholesaler_pipeline').doc('operator_board');
  const { action, items } = req.data || {};
  if (action === 'save' && Array.isArray(items)) {
    await ref.set({
      items,
      updatedAt: new Date().toISOString(),
      updatedBy: callerEmail,
    }, { merge: true });
    return { ok: true, count: items.length };
  }

  const snap = await ref.get();
  return { ok: true, items: snap.exists ? (snap.data().items || []) : null };
});

// ═══════════════════════════════════════════════════════════════════════════
// AGENT 12: enrichLeadOnDemand — Server-Side Apollo + PDL Enrichment
// ═══════════════════════════════════════════════════════════════════════════
exports.enrichLeadOnDemand = onCall({ enforceAppCheck: false }, async (req) => {
  if (!req.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
  }
  const callerUid   = req.auth.uid;
  const callerEmail = (req.auth.token.email || '').toLowerCase();
  const isOperator  = OPERATOR_ALLOWLIST.includes(callerEmail);
  const { masterLeadId, force } = req.data || {};

  if (!masterLeadId || typeof masterLeadId !== 'string') {
    throw new functions.https.HttpsError('invalid-argument', 'masterLeadId is required.');
  }

  if (!isOperator) {
    const assignSnap = await db.collection('lead_assignments')
      .where('ownerUid', '==', callerUid)
      .where('masterLeadId', '==', masterLeadId)
      .limit(1)
      .get();
    if (assignSnap.empty) {
      throw new functions.https.HttpsError('permission-denied', 'Not authorized to enrich this contact.');
    }
  }

  const leadRef  = db.collection('master_leads').doc(masterLeadId);
  const leadSnap = await leadRef.get();
  if (!leadSnap.exists) {
    throw new functions.https.HttpsError('not-found', 'Contact not found.');
  }

  const leadData = { id: leadSnap.id, ...leadSnap.data() };
  if (leadData.email && leadData.phone && !(force && isOperator)) {
    return {
      ok: true,
      updated: false,
      alreadyComplete: true,
      fields: {
        email: leadData.email,
        phone: leadData.phone,
        linkedInUrl: leadData.linkedInUrl || '',
      },
      providers: [],
    };
  }

  const result = await enrichLeadRecord(leadData);
  if (result.updated && result.patch) {
    await leadRef.update(result.patch);
    await log('lead_enriched', {
      masterLeadId,
      ownerUid: callerUid,
      sources: result.patch.enrichmentSources || [],
      agentId: 'enrichLeadOnDemand_v1',
      detail: `Enriched via ${(result.patch.enrichmentSources || []).join(', ') || 'none'}`,
    });
  }

  return {
    ok: true,
    updated: result.updated,
    skipped: result.skipped || null,
    fields: result.fields || {},
    providers: (result.providers || []).map(p => ({
      provider: p.provider,
      matched: Boolean(p.matched),
      skipped: p.skipped || null,
      status: p.status || null,
      reason: p.reason || p.rejected || null,
    })),
  };
});

// ═══════════════════════════════════════════════════════════════════════════
// AGENT 13: CRM Integrations (HubSpot, Salesforce, Follow Up Boss, Webhook)
// Credentials live in Admin-SDK-only `crm_secrets/{uid}` (never client-readable).
// Automatically migrates any legacy `users/{uid}/data/crmIntegrations` doc on access.
// ═══════════════════════════════════════════════════════════════════════════
async function _loadUserCrmSecrets(uid) {
  const secretRef = db.collection('crm_secrets').doc(uid);
  const secretSnap = await secretRef.get();
  if (secretSnap.exists) return secretSnap.data() || {};

  const legacyRef = db.collection('users').doc(uid).collection('data').doc('crmIntegrations');
  const legacySnap = await legacyRef.get();
  if (!legacySnap.exists) return {};

  const data = legacySnap.data() || {};
  await secretRef.set(data, { merge: true });
  await legacyRef.delete().catch(() => {});
  return data;
}

exports.saveCrmIntegrations = onCall({ enforceAppCheck: false }, async (req) => {
  if (!req.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
  }
  const uid  = req.auth.uid;
  const data = req.data || {};
  const ref  = db.collection('crm_secrets').doc(uid);
  const existing = await _loadUserCrmSecrets(uid);
  const next = {
    hubspot:      { ...(existing.hubspot || {}) },
    salesforce:   { ...(existing.salesforce || {}) },
    followupboss: { ...(existing.followupboss || {}) },
    webhook:      { ...(existing.webhook || {}) },
    updatedAt:    new Date().toISOString(),
  };

  try {
    if (data.hubspot?.clear) {
      next.hubspot = {};
    } else if (typeof data.hubspot?.accessToken === 'string' && data.hubspot.accessToken.trim()) {
      next.hubspot.accessToken = data.hubspot.accessToken.trim();
    }

    if (data.salesforce?.clear) {
      next.salesforce = {};
    } else if (data.salesforce) {
      if (typeof data.salesforce.instanceUrl === 'string' && data.salesforce.instanceUrl.trim()) {
        next.salesforce.instanceUrl = assertSafeHttpsUrl(data.salesforce.instanceUrl, 'Salesforce Instance URL');
      }
      if (typeof data.salesforce.accessToken === 'string' && data.salesforce.accessToken.trim()) {
        next.salesforce.accessToken = data.salesforce.accessToken.trim();
      }
    }

    if (data.followupboss?.clear) {
      next.followupboss = {};
    } else if (typeof data.followupboss?.apiKey === 'string' && data.followupboss.apiKey.trim()) {
      next.followupboss.apiKey = data.followupboss.apiKey.trim();
    }

    if (data.webhook?.clear) {
      next.webhook = {};
    } else if (data.webhook) {
      if (typeof data.webhook.webhookUrl === 'string' && data.webhook.webhookUrl.trim()) {
        next.webhook.webhookUrl = assertSafeHttpsUrl(data.webhook.webhookUrl, 'Webhook URL');
      }
      if (typeof data.webhook.webhookSecret === 'string' && data.webhook.webhookSecret.trim()) {
        next.webhook.webhookSecret = data.webhook.webhookSecret.trim();
      }
    }
  } catch (err) {
    throw new functions.https.HttpsError('invalid-argument', err.message);
  }

  await ref.set(next);
  await db.collection('users').doc(uid).collection('data').doc('crmIntegrations').delete().catch(() => {});
  return { ok: true, summary: sanitizeCrmDocSummary(next) };
});

exports.getCrmIntegrationStatus = onCall({ enforceAppCheck: false }, async (req) => {
  if (!req.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
  }
  const docData = await _loadUserCrmSecrets(req.auth.uid);
  return { ok: true, summary: sanitizeCrmDocSummary(docData) };
});

exports.syncLeadToCRM = onCall({ enforceAppCheck: false }, async (req) => {
  if (!req.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
  }
  const callerUid   = req.auth.uid;
  const callerEmail = (req.auth.token.email || '').toLowerCase();
  const isOperator  = OPERATOR_ALLOWLIST.includes(callerEmail);
  const { provider, masterLeadId, lead = {} } = req.data || {};
  const key = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  const handler = CRM_DISPATCH[key];

  if (!handler) {
    throw new functions.https.HttpsError('invalid-argument', `Unsupported CRM provider "${provider}".`);
  }

  const credsDoc = await _loadUserCrmSecrets(callerUid);
  const providerCreds = credsDoc[key];
  if (!providerCreds || Object.keys(providerCreds).length === 0) {
    throw new functions.https.HttpsError('failed-precondition', `${key} is not configured in Settings yet.`);
  }

  let serverLead = {};
  if (masterLeadId && typeof masterLeadId === 'string') {
    if (!isOperator) {
      const assignSnap = await db.collection('lead_assignments')
        .where('ownerUid', '==', callerUid)
        .where('masterLeadId', '==', masterLeadId)
        .limit(1)
        .get();
      if (assignSnap.empty) {
        throw new functions.https.HttpsError('permission-denied', 'Not authorized to sync this lead.');
      }
    }
    const mlSnap = await db.collection('master_leads').doc(masterLeadId).get();
    if (mlSnap.exists) serverLead = { masterLeadId: mlSnap.id, ...mlSnap.data() };
  }

  const mergedLead = normalizeLeadPayload({ ...serverLead, ...lead, masterLeadId: masterLeadId || lead.masterLeadId });

  try {
    const syncRes = await handler(mergedLead, providerCreds, callerEmail);
    await log('crm_sync', {
      provider: key,
      ownerUid: callerUid,
      masterLeadId: mergedLead.id || null,
      remoteId: syncRes.remoteId || null,
      agentId: 'syncLeadToCRM_v1',
      detail: syncRes.message,
    });
    return syncRes;
  } catch (err) {
    throw new functions.https.HttpsError('failed-precondition', err.message || 'CRM sync failed.');
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// AGENT 14: Google Stack Helpers (Gemini Extraction, Street View, Ads Loop)
// ═══════════════════════════════════════════════════════════════════════════
async function _verifyCallerLeadAccess(callerUid, callerEmail, masterLeadId) {
  if (!masterLeadId || typeof masterLeadId !== 'string') return;
  if (OPERATOR_ALLOWLIST.includes((callerEmail || '').toLowerCase())) return;
  const assignSnap = await db.collection('lead_assignments')
    .where('ownerUid', '==', callerUid)
    .where('masterLeadId', '==', masterLeadId)
    .limit(1)
    .get();
  if (assignSnap.empty) {
    throw new functions.https.HttpsError('permission-denied', 'Not authorized for this contact.');
  }
}

exports.extractDealFromNotes = onCall({ enforceAppCheck: false }, async (req) => {
  if (!req.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
  }
  const { notes, prospect = {}, masterLeadId = null } = req.data || {};
  await _verifyCallerLeadAccess(req.auth.uid, req.auth.token.email, masterLeadId);

  try {
    const extracted = await extractDealFromNotesWithGemini({
      notes,
      prospect,
      apiKey: process.env.GEMINI_API_KEY,
    });
    return { ok: true, extracted };
  } catch (err) {
    throw new functions.https.HttpsError('failed-precondition', err.message || 'Gemini deal extraction failed.');
  }
});

exports.generateLocalAdCopy = onCall({ enforceAppCheck: false }, async (req) => {
  if (!req.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
  }
  const { targetCity, targetState, nicheName, avgDealValue, conversionNote } = req.data || {};
  try {
    const adCopy = await generateLocalAdCopyWithGemini({
      targetCity,
      targetState,
      nicheName,
      avgDealValue,
      conversionNote,
      apiKey: process.env.GEMINI_API_KEY,
    });
    return { ok: true, adCopy };
  } catch (err) {
    throw new functions.https.HttpsError('failed-precondition', err.message || 'Gemini ad copy generation failed.');
  }
});

exports.getPropertyStreetView = onCall({ enforceAppCheck: false }, async (req) => {
  if (!req.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
  }
  const { lat, lng, address, masterLeadId = null, size } = req.data || {};
  await _verifyCallerLeadAccess(req.auth.uid, req.auth.token.email, masterLeadId);

  try {
    return await fetchStreetViewPreview({
      lat,
      lng,
      address,
      size,
      apiKey: process.env.GOOGLE_MAPS_API_KEY,
    });
  } catch (err) {
    throw new functions.https.HttpsError('failed-precondition', err.message || 'Street View lookup failed.');
  }
});

exports.exportAdsConversions = onCall({ enforceAppCheck: false }, async (req) => {
  if (!req.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
  }
  const { handoffs, customerId, conversionActionMap } = req.data || {};
  let rows = Array.isArray(handoffs) ? handoffs : null;
  if (!rows) {
    const caSnap = await db.collection('users').doc(req.auth.uid).collection('data').doc('clickAnalytics').get();
    rows = caSnap.exists ? (caSnap.data()?.handoffs || []) : [];
  }
  const formatted = formatGoogleAdsDataManagerPayload({
    handoffs: rows,
    customerId: customerId || process.env.GOOGLE_ADS_CUSTOMER_ID || '',
    conversionActionMap: conversionActionMap || {},
  });
  return {
    ok: true,
    apiUploadConfigured: Boolean(process.env.GOOGLE_ADS_DEVELOPER_TOKEN && process.env.GOOGLE_ADS_REFRESH_TOKEN),
    ...formatted,
  };
});

// ═══════════════════════════════════════════════════════════════════════════
// AGENT 15: clickContractsWebhook — Inbound Deal Stage Sync (HMAC-SHA256)
// POST /clickContractsWebhook
// Header: X-ClickContracts-Signature: sha256=<hex>
// ═══════════════════════════════════════════════════════════════════════════
exports.clickContractsWebhook = onRequest({ cors: false, rawBody: true }, async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed — use POST' });
  }

  const webhookSecret = process.env.CLICK_CONTRACTS_WEBHOOK_SECRET;
  if (!webhookSecret || !String(webhookSecret).trim()) {
    return res.status(503).json({
      error: 'CLICK_CONTRACTS_WEBHOOK_SECRET not configured yet in functions/.env',
    });
  }

  const sigHeader = req.get('x-clickcontracts-signature') || req.get('x-signature-256') || '';
  if (!verifyClickContractsSignature(req.rawBody || JSON.stringify(req.body || {}), sigHeader, webhookSecret)) {
    return res.status(401).json({ error: 'Invalid webhook signature' });
  }

  let update;
  try {
    update = normalizeClickContractsWebhookPayload(req.body || {});
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const caRef = db.collection('users').doc(update.ownerUid).collection('data').doc('clickAnalytics');
  try {
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(caRef);
      const existing = snap.exists ? (snap.data()?.handoffs || []) : [];
      const applied = applyClickContractsStageUpdate(existing, update);
      if (!applied.matched) return { matched: false };

      tx.set(caRef, {
        handoffs: applied.handoffs,
        updatedAt: new Date().toISOString(),
      }, { merge: true });
      return { matched: true, updatedRecord: applied.updatedRecord };
    });

    if (!result.matched) {
      return res.status(404).json({ error: 'Matching Click Contracts handoff record not found' });
    }

    await Promise.all([
      db.collection('funnel_events').add({
        event: 'click_contracts_stage_synced',
        advisorUid: update.ownerUid,
        prospectId: result.updatedRecord.prospectId || null,
        stage: update.stage,
        externalDealId: update.externalDealId || null,
        app: 'click-contacts',
        ts: new Date().toISOString(),
      }),
      log('click_contracts_webhook', {
        ownerUid: update.ownerUid,
        handoffId: result.updatedRecord.id || null,
        stage: update.stage,
        externalDealId: update.externalDealId || null,
        agentId: 'clickContractsWebhook_v1',
        detail: `Synced Click Contracts stage -> ${update.stage}`,
      }),
    ]);

    return res.status(200).json({ ok: true, handoff: result.updatedRecord });
  } catch (err) {
    console.error('[clickContractsWebhook] Error:', err);
    return res.status(500).json({ error: 'Internal webhook error' });
  }
});

