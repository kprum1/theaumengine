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
const {
  saveCrmConfig,
  getCrmStatus,
  syncLead,
  enrichLead,
  extractDeal,
  generateAdCopy,
  getStreetView,
  exportAds,
  searchLeads,
  handleClickContractsWebhook,
} = require('./lib/service_handlers');
const {
  computeServiceStates,
  extractQueueLeadStates,
  getCandidateAdvisorsForLead,
  queryShardedAdvisorPool,
} = require('./lib/routing_sharding');
const {
  dispatchDigestBatches,
  processDigestBatch,
  verifyDigestWorkerSignature,
} = require('./lib/digest_dispatcher');
const {
  DEFAULT_OPERATOR_ALLOWLIST,
  getAllDocsByRefs,
  fetchMasterLeadsMap,
  countQuery,
  createFirestoreRepository,
} = require('./lib/firestore_repository');

admin.initializeApp();
const db = admin.firestore();
const repo = createFirestoreRepository(db, { operatorAllowlist: DEFAULT_OPERATOR_ALLOWLIST });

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

const ROUTING_BATCH_LIMIT = 100;
const STALE_LOCK_SCAN_LIMIT = 25;

// ============================================================
// AGENT 2: processRoutingQueue — runs every 5 minutes
// Loads advisor_pool + policy once per tick, caches per-UID counts,
// and processes up to 100 pending items + stale-lock recoveries.
// ============================================================
exports.processRoutingQueue = onSchedule('every 5 minutes', async (event) => {
    console.info('[RoutingQueue] Tick — scanning pending & stale items…');
    const now = new Date().toISOString();

    const [pendingSnap, processingSnap] = await Promise.all([
      db.collection('routing_queue')
        .where('status', '==', 'pending')
        .orderBy('createdAt')
        .limit(ROUTING_BATCH_LIMIT)
        .get(),
      db.collection('routing_queue')
        .where('status', '==', 'processing')
        .orderBy('createdAt')
        .limit(STALE_LOCK_SCAN_LIMIT)
        .get()
        .catch(() => ({ docs: [] })),
    ]);

    const staleDocs = (processingSnap.docs || []).filter(d => {
      const data = d.data() || {};
      return data.lockedUntil && data.lockedUntil < now && (Number(data.attempts) || 0) < 5;
    });

    const queueDocs = [...pendingSnap.docs, ...staleDocs].slice(0, ROUTING_BATCH_LIMIT);
    if (!queueDocs.length) {
      console.info('[RoutingQueue] No pending items.');
      return;
    }

    const prefetchedLeadsMap = await fetchMasterLeadsMap(db, queueDocs.map(d => d.data()?.masterLeadId), 200);
    const leadStates = extractQueueLeadStates(prefetchedLeadsMap);
    const routingContext = await _loadRoutingTickContext(leadStates);

    for (const queueDoc of queueDocs) {
      await processQueueItem(queueDoc, routingContext, prefetchedLeadsMap);
    }
  });

async function _loadRoutingTickContext(leadStates = []) {
  const [shardResult, policySnap] = await Promise.all([
    queryShardedAdvisorPool(db, leadStates),
    db.collection('routing_policies').doc('default_v1').get(),
  ]);

  const weights = policySnap.exists
    ? policySnap.data().weights
    : { nicheMatch: 0.40, geographyMatch: 0.20, aumBandMatch: 0.20, capacityHeadroom: 0.10, fairness: 0.10 };

  return {
    poolDocs: shardResult.poolDocs,
    stateShardIndex: shardResult.stateShardIndex,
    shardedQueryUsed: shardResult.shardedQueryUsed,
    weights,
    activeCountCache: new Map(),
  };
}

// ── Sub-pipeline for a single queue item ───────────────────
async function processQueueItem(queueDoc, routingContext = null, prefetchedLeadsMap = null) {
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
    const lead = prefetchedLeadsMap?.[q.masterLeadId]
      || await repo.getMasterLead(q.masterLeadId);
    if (!lead) {
      await qRef.update({ status: 'failed', updatedAt: new Date().toISOString() });
      return;
    }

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

    const leadState = (lead.state || '').toUpperCase();
    const ctx = routingContext || await _loadRoutingTickContext(leadState ? [leadState] : []);

    // ── Step B: runEligibility ──────────────────────────
    const eligibleAdvisors = await runEligibility(lead, ctx);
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
    const scored = await runScoring(lead, eligibleAdvisors, ctx.weights);
    const winner = scored[0]; // Highest score wins

    // ── Step D: finalizeAssignment ──────────────────────
    await finalizeAssignment(lead, q.masterLeadId, winner, qRef, ctx);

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

async function _getAdvisorActiveLeadCount(uid, activeCountCache) {
  if (activeCountCache && activeCountCache.has(uid)) {
    return activeCountCache.get(uid);
  }
  const [legacyCount, alCount] = await Promise.all([
    countQuery(
      db.collection('lead_assignments')
        .where('ownerUid', '==', uid)
        .where('ownershipStatus', '==', 'active')
    ),
    countQuery(
      db.collection('al_assignments')
        .where('advisorUid', '==', uid)
        .where('status', 'in', ['New', 'active', 'Contacted', 'In Progress'])
    ),
  ]);
  const totalActive = legacyCount + alCount;
  if (activeCountCache) activeCountCache.set(uid, totalActive);
  return totalActive;
}

// ── runEligibility ──────────────────────────────────────────
// Filters hoisted advisor_pool docs in memory first (Gates 0–2),
// then resolves active counts via memoized .count() aggregations (Gate 3).
async function runEligibility(lead, routingContext = null) {
  const leadState = (lead.state || '').toUpperCase();
  const ctx = routingContext || await _loadRoutingTickContext(leadState ? [leadState] : []);
  const candidatePool = getCandidateAdvisorsForLead(ctx, leadState);
  const leadNiches = [lead.nicheId, lead.reNicheId]
    .filter(Boolean)
    .map(n => String(n).toLowerCase());
  const leadVerticals = (
    Array.isArray(lead.verticals) && lead.verticals.length
      ? lead.verticals
      : [lead.vertical || 'financial_advisor']
  ).map(v => String(v).toLowerCase());
  const leadAUM = parseAUM(lead.estimatedAUM);

  // Fast in-memory pre-filter (Gates 0–2) on sharded candidates before any count queries
  const matchedAdvisors = [];
  for (const { uid, data: ap } of candidatePool) {
    const advisorVertical = (ap.vertical || 'financial_advisor').toLowerCase();
    if (!leadVerticals.includes(advisorVertical)) continue;

    const nicheIds = (ap.nicheIds || []).map(n => n.toLowerCase());
    if (
      leadNiches.length > 0 &&
      nicheIds.length > 0 &&
      !nicheIds.includes('all') &&
      !leadNiches.some(ln => nicheIds.includes(ln))
    ) continue;

    const licensedStates = ap.licensedStates || [];
    if (licensedStates.length > 0 && !licensedStates.includes(leadState)) continue;

    matchedAdvisors.push({ uid, ap });
  }

  // Resolve counts in bounded batches for matching advisors
  const eligible = [];
  const COUNT_BATCH = 25;
  for (let i = 0; i < matchedAdvisors.length; i += COUNT_BATCH) {
    const slice = matchedAdvisors.slice(i, i + COUNT_BATCH);
    const counts = await Promise.all(
      slice.map(({ uid }) => _getAdvisorActiveLeadCount(uid, ctx.activeCountCache))
    );
    for (let j = 0; j < slice.length; j++) {
      const { uid, ap } = slice[j];
      const totalActive = counts[j];
      const cap = ap.activeLeadCap || 25;
      const capPolicy = (ap.capPolicy || 'hard').toLowerCase();
      const effectiveCap = capPolicy === 'soft' ? cap + 1 : cap;
      if (totalActive >= effectiveCap) {
        console.info(`[Eligibility] ${uid} at cap (${totalActive}/${cap}, policy:${capPolicy}) — skipping`);
        continue;
      }

      if (capPolicy === 'soft' && totalActive >= cap) {
        console.warn(`[Eligibility] ${uid} entering soft-cap overflow slot (${totalActive}/${cap}) — routing allowed with warning`);
        await log('cap_overflow_warning', {
          ownerUid: uid,
          firmName: ap.firmName || uid,
          totalActive, cap,
          capPolicy: 'soft',
          agentId: 'runEligibility_v1',
          detail: `Soft-cap overflow: ${totalActive}/${cap} — routing 1 extra lead`,
        });
      }

      const bandOK = checkAUMBand(leadAUM, ap.targetAUMBands || []);
      eligible.push({ uid, profile: ap, activeCount: totalActive, bandOK });
    }
  }

  return eligible;
}

// ── runScoring ──────────────────────────────────────────────
// Applies the weighted routing policy to score each eligible advisor.
// Weights come from routing_policies/default_v1 (hoisted per tick).
async function runScoring(lead, advisors, preloadedWeights = null) {
  let weights = preloadedWeights;
  if (!weights) {
    const policySnap = await db.collection('routing_policies').doc('default_v1').get();
    weights = policySnap.exists
      ? policySnap.data().weights
      : { nicheMatch: 0.40, geographyMatch: 0.20, aumBandMatch: 0.20, capacityHeadroom: 0.10, fairness: 0.10 };
  }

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
async function finalizeAssignment(lead, masterLeadId, winner, queueRef, routingContext = null) {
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

  // 4. Maintain denormalized counter on advisor_pool
  batch.set(db.collection('advisor_pool').doc(winner.uid), {
    activeLeadCount: admin.firestore.FieldValue.increment(1),
    updatedAt: now,
  }, { merge: true });

  await batch.commit();

  if (routingContext?.activeCountCache) {
    const prev = routingContext.activeCountCache.get(winner.uid);
    if (typeof prev === 'number') {
      routingContext.activeCountCache.set(winner.uid, prev + 1);
    }
  }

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

    // ── Track 1: SLA breach audit (capped + batch flag lookup) ─────
    const laBreached = await db.collection('lead_assignments')
      .where('ownershipStatus', '==', 'active')
      .where('slaDeadline', '<', now)
      .limit(500)
      .get();

    if (!laBreached.empty) {
      const flagRefs = laBreached.docs.map(d => db.collection('governance_flags').doc(`lead_assignments_${d.id}`));
      const existingSnaps = await getAllDocsByRefs(db, flagRefs, 200);
      const existingSet = new Set(existingSnaps.filter(s => s?.exists).map(s => s.id));
      for (const doc of laBreached.docs) {
        const flagId = `lead_assignments_${doc.id}`;
        if (existingSet.has(flagId)) continue;
        const a = doc.data();
        await _flagStale({
          collection: 'lead_assignments', docId: doc.id,
          masterLeadId: a.masterLeadId, ownerUid: a.ownerUid,
          assignedAt: a.assignedAt, status: a.advisorStatus || a.status,
          slaWindowDays, now, skipExistsCheck: true,
        });
        flagged++;
      }
    }
    console.info(`[Governance] SLA breaches: ${laBreached.size}`);

    // ── Track 2: Cap-warning sweep (count aggregations + batched flag reads) ──
    let capWarnings = 0;
    const poolSnap = await db.collection('advisor_pool')
      .where('eligibleForRouting', '==', true)
      .select('activeLeadCap', 'capPolicy', 'firmName')
      .get();

    const flagRefs = poolSnap.docs.map(d => db.collection('governance_flags').doc(`cap_warning_${d.id}`));
    const flagSnaps = await getAllDocsByRefs(db, flagRefs, 200);
    const flagById = new Map(flagSnaps.filter(Boolean).map(s => [s.id, s]));

    const GOV_BATCH = 20;
    for (let i = 0; i < poolSnap.docs.length; i += GOV_BATCH) {
      const slice = poolSnap.docs.slice(i, i + GOV_BATCH);
      const activeCounts = await Promise.all(
        slice.map(poolDoc => countQuery(
          db.collection('lead_assignments')
            .where('ownerUid', '==', poolDoc.id)
            .where('ownershipStatus', '==', 'active')
        ))
      );

      for (let j = 0; j < slice.length; j++) {
        const poolDoc     = slice[j];
        const ap          = poolDoc.data() || {};
        const uid         = poolDoc.id;
        const cap         = ap.activeLeadCap || 25;
        const capPolicy   = (ap.capPolicy || 'hard').toLowerCase();
        const threshold   = capPolicy === 'soft' ? Math.max(0, capWarningPct - 0.05) : capWarningPct;
        const warnAt      = Math.floor(cap * threshold);
        const totalActive = activeCounts[j];
        const flagId      = `cap_warning_${uid}`;
        const existingFlag = flagById.get(flagId);

        if (totalActive >= warnAt) {
          if (existingFlag?.exists && !existingFlag.data().resolvedAt) {
            await db.collection('governance_flags').doc(flagId).update({
              totalActive, cap, warnAt, capWarningPct: threshold, updatedAt: now,
            });
          } else {
            await db.collection('governance_flags').doc(flagId).set({
              reason: 'approaching_cap', ownerUid: uid, firmName: ap.firmName || uid,
              cap, capPolicy, capWarningPct: threshold, warnAt, totalActive,
              pctFull: Math.round((totalActive / cap) * 100),
              flaggedAt: now, updatedAt: now, resolvedAt: null, resolvedBy: null, resolution: null,
              sourceCollection: 'lead_assignments',
            });
            await log('cap_warning_flagged', {
              ownerUid: uid, firmName: ap.firmName || uid, totalActive, cap, warnAt, capPolicy,
              agentId: 'runGovernance_v1',
              detail: `Cap warning: ${totalActive}/${cap} (${Math.round(totalActive / cap * 100)}%) — policy:${capPolicy}`,
            });
            capWarnings++;
          }
        } else if (existingFlag?.exists && !existingFlag.data().resolvedAt) {
          await db.collection('governance_flags').doc(flagId).update({
            resolvedAt: now, resolvedBy: 'runGovernance_v1',
            resolution: 'cap_dropped_below_threshold', totalActive, updatedAt: now,
          });
          console.info(`[Governance] Auto-resolved cap warning for ${uid} (${totalActive}/${cap})`);
        }
      }
    }

    console.info(`[Governance] Cap warnings raised: ${capWarnings}`);
    console.info(`[Governance] ✅ Total SLA flags: ${flagged} | Cap warnings: ${capWarnings}`);
  });


// Helper: write a governance_flags doc (idempotent by docId)
async function _flagStale({ collection, docId, masterLeadId, ownerUid, assignedAt, status, slaWindowDays, now, skipExistsCheck = false }) {
  const flagId = `${collection}_${docId}`;
  if (!skipExistsCheck) {
    const existing = await db.collection('governance_flags').doc(flagId).get();
    if (existing.exists) return; // already flagged
  }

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
  const runId   = `digest_${now.toISOString().slice(0, 10)}_${Date.now()}`;
  const dateStr = now.toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
  });

  const dispatchResult = await dispatchDigestBatches({
    runId,
    uids,
    byAdvisor,
    dateStr,
    since,
    db,
    authAdmin: admin.auth(),
    resendClient: resend,
    env: process.env,
    getGoogleAccessToken: async () => {
      const tok = await admin.credential.applicationDefault().getAccessToken();
      return tok?.access_token || '';
    },
  });

  const sent = dispatchResult.sent || 0;
  const failed = dispatchResult.failed || 0;

  // Audit log
  await db.collection('routing_logs').add({
    event:         'daily_digest_sent',
    agentId:       'sendDailyDigest_v3',
    runId,
    fanoutMode:    dispatchResult.mode,
    queuedBatches: dispatchResult.queuedBatches,
    failedBatches: dispatchResult.failedBatches,
    advisorCount:  uids.length,
    sent,
    failed,
    since,
    timestamp:     now.toISOString(),
  });

  console.info(`[DigestCron] 🏁 Done — Mode: ${dispatchResult.mode} | Batches: ${dispatchResult.queuedBatches} | Sent: ${sent} | Failed: ${failed}`);
});

exports.processDailyDigestBatch = onRequest({ cors: false, rawBody: true }, async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed — use POST' });
  }
  const workerSecret = process.env.DIGEST_WORKER_SECRET;
  if (!workerSecret || !String(workerSecret).trim()) {
    return res.status(503).json({ error: 'DIGEST_WORKER_SECRET not configured yet in functions/.env' });
  }
  const sigHeader = req.get('x-digest-worker-signature') || '';
  const rawPayload = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});
  if (!verifyDigestWorkerSignature(rawPayload, sigHeader, workerSecret)) {
    return res.status(401).json({ error: 'Invalid digest worker signature' });
  }
  const resendKey = process.env.RESEND_API_KEY;
  if (!resendKey) {
    return res.status(503).json({ error: 'RESEND_API_KEY not configured' });
  }
  const { uids = [], dateStr, since, runId = 'manual' } = req.body || {};
  const result = await processDigestBatch({
    uids,
    dateStr: dateStr || new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }),
    since,
    db,
    authAdmin: admin.auth(),
    resendClient: new Resend(resendKey),
  });
  return res.status(200).json({ ok: true, runId, ...result });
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
  const { ids, advisorMode, vertical } = req.data || {};
  return repo.getLeadsForCaller({
    callerUid: req.auth.uid,
    callerEmail: req.auth.token.email || '',
    ids,
    advisorMode,
    vertical,
  });
});

exports.searchMasterLeads = onCall({ enforceAppCheck: false }, (req) => _runCallableService(req, searchLeads));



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
      const metaState = meta.geography ? String(meta.geography).trim().toUpperCase().slice(0, 2) : '';
      const provisionalStates = /^[A-Z]{2}$/.test(metaState) ? [metaState] : [];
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
        licensedStates:     provisionalStates,
        serviceStates:      computeServiceStates(provisionalStates),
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
  const [presSnap, poolSnap, evSnap, assignSnap, mlSnap, allAssignSnap, govSnap, econSnap, outcomesSnap, totalMasterLeadsCount, totalAssignmentsCount] = await Promise.all([
    db.collection('operator_presence').orderBy('lastSeen', 'desc').get().catch(() => ({ docs: [] })),
    db.collection('advisor_pool').get().catch(() => ({ docs: [] })),
    db.collection('funnel_events').where('ts', '>=', since).limit(3000).get().catch(() => ({ docs: [] })),
    db.collection('lead_assignments').where('assignedAt', '>=', since).limit(2000).get().catch(() => ({ docs: [] })),
    db.collection('master_leads').orderBy('ingestedAt', 'desc').limit(500).get().catch(() => ({ docs: [] })),
    db.collection('lead_assignments').limit(5000).get().catch(() => ({ docs: [] })),
    db.collection('governance_flags').orderBy('flaggedAt', 'desc').limit(200).get().catch(() => ({ docs: [] })),
    db.collection('pilot_economics').get().catch(() => ({ docs: [] })),
    db.collection('outreach_outcomes').limit(2000).get().catch(() => ({ docs: [] })),
    countQuery(db.collection('master_leads')).catch(() => 0),
    countQuery(db.collection('lead_assignments')).catch(() => 0),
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
    totals: {
      masterLeads: totalMasterLeadsCount,
      assignments: totalAssignmentsCount,
      advisors:    poolSnap.docs.length,
    },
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
async function _runCallableService(req, handler) {
  if (!req.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
  }
  const caller = {
    uid: req.auth.uid,
    email: (req.auth.token.email || '').toLowerCase(),
  };
  try {
    return await handler({ repo, env: process.env, caller, data: req.data || {} });
  } catch (err) {
    const validCodes = new Set(['invalid-argument', 'permission-denied', 'not-found', 'failed-precondition', 'unauthenticated']);
    const code = validCodes.has(err?.code) ? err.code : 'failed-precondition';
    throw new functions.https.HttpsError(code, err?.message || 'Service request failed.');
  }
}

exports.enrichLeadOnDemand = onCall({ enforceAppCheck: false }, (req) => _runCallableService(req, enrichLead));

// ═══════════════════════════════════════════════════════════════════════════
// AGENT 13: CRM Integrations (HubSpot, Salesforce, FUB, GHL, kvCORE, Lofty, Pipedrive, Webhook)
// Credentials live in Admin-SDK-only `crm_secrets/{uid}` (never client-readable).
// ═══════════════════════════════════════════════════════════════════════════
exports.saveCrmIntegrations = onCall({ enforceAppCheck: false }, (req) => _runCallableService(req, saveCrmConfig));

exports.getCrmIntegrationStatus = onCall({ enforceAppCheck: false }, (req) => _runCallableService(req, getCrmStatus));

exports.syncLeadToCRM = onCall({ enforceAppCheck: false }, (req) => _runCallableService(req, syncLead));

// ═══════════════════════════════════════════════════════════════════════════
// AGENT 14: Google Stack Helpers (Gemini Extraction, Street View, Ads Loop)
// ═══════════════════════════════════════════════════════════════════════════
exports.extractDealFromNotes = onCall({ enforceAppCheck: false }, (req) => _runCallableService(req, extractDeal));

exports.generateLocalAdCopy = onCall({ enforceAppCheck: false }, (req) => _runCallableService(req, generateAdCopy));

exports.getPropertyStreetView = onCall({ enforceAppCheck: false }, (req) => _runCallableService(req, getStreetView));

exports.exportAdsConversions = onCall({ enforceAppCheck: false }, (req) => _runCallableService(req, exportAds));

// ═══════════════════════════════════════════════════════════════════════════
// AGENT 15: clickContractsWebhook — Inbound Deal Stage Sync (HMAC-SHA256)
// POST /clickContractsWebhook
// Header: X-ClickContracts-Signature: sha256=<hex>
// ═══════════════════════════════════════════════════════════════════════════
exports.clickContractsWebhook = onRequest({ cors: false, rawBody: true }, async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed — use POST' });
  }
  const sigHeader = req.get('x-clickcontracts-signature') || req.get('x-signature-256') || '';
  try {
    const result = await handleClickContractsWebhook({
      repo,
      env: process.env,
      rawBody: req.rawBody,
      signatureHeader: sigHeader,
      body: req.body || {},
    });
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error('[clickContractsWebhook] Error:', err);
    return res.status(500).json({ error: 'Internal webhook error' });
  }
});

