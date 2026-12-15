'use strict';

const { applyClickContractsStageUpdate } = require('../click_contracts');
const { computeServiceStates } = require('./routing_sharding');
const { createSecretsCipher } = require('./secrets_crypto');

const ALLOWED_WORKSPACE_DOCS = new Set([
  'nicheProfile',
  'nicheAnswers',
  'icpConfig',
  'advisorProfile',
  'notes',
  'weeklyCommitments',
  'clickAnalytics',
]);

const ALLOWED_ASSIGNMENT_UPDATE_KEYS = [
  'status',
  'advisorStatus',
  'outcome',
  'replyType',
  'replyOutcome',
  'notes',
];

const DEFAULT_OPERATOR_ALLOWLIST = [
  'kosal@fin-tegration.com',
  'kprum1@gmail.com',
  'kerby@kerbyandcristina.com',
];

async function getAllDocsByRefs(db, refs, chunkSize = 200) {
  const list = Array.isArray(refs) ? refs.filter(Boolean) : [];
  if (!list.length) return [];
  if (typeof db.getAll !== 'function') {
    const snaps = await Promise.all(list.map(ref => ref.get().catch(() => null)));
    return snaps.filter(Boolean);
  }
  const out = [];
  for (let i = 0; i < list.length; i += chunkSize) {
    const chunk = list.slice(i, i + chunkSize);
    const snaps = await db.getAll(...chunk);
    out.push(...snaps);
  }
  return out;
}

async function fetchMasterLeadsMap(db, ids, chunkSize = 200) {
  const uniqueIds = [...new Set((ids || []).filter(id => typeof id === 'string' && id.trim()))];
  if (!uniqueIds.length) return {};
  const refs = uniqueIds.map(id => db.collection('master_leads').doc(id));
  const snaps = await getAllDocsByRefs(db, refs, chunkSize);
  const byId = {};
  for (const snap of snaps) {
    if (snap && snap.exists) byId[snap.id] = { id: snap.id, ...snap.data() };
  }
  return byId;
}

async function countQuery(queryRef) {
  if (typeof queryRef.count === 'function') {
    const snap = await queryRef.count().get();
    return Number(snap?.data?.().count ?? 0);
  }
  const snap = await queryRef.get();
  return snap.size;
}

function createFirestoreRepository(db, { operatorAllowlist = DEFAULT_OPERATOR_ALLOWLIST, env = process.env, encryptSecrets = null, decryptSecrets = null } = {}) {
  const allowlist = operatorAllowlist.map(e => String(e || '').toLowerCase());
  const isOperatorEmail = (email) => allowlist.includes(String(email || '').toLowerCase());
  const defaultCipher = (!encryptSecrets || !decryptSecrets) ? createSecretsCipher(env) : null;
  const _encryptSecrets = encryptSecrets || ((doc, uid) => defaultCipher.encrypt(doc, uid));
  const _decryptSecrets = decryptSecrets || ((doc, uid) => defaultCipher.decrypt(doc, uid));

  async function verifyCallerLeadAccess(callerUid, callerEmail, masterLeadId) {
    if (!masterLeadId || typeof masterLeadId !== 'string') return;
    if (isOperatorEmail(callerEmail)) return;
    const assignSnap = await db.collection('lead_assignments')
      .where('ownerUid', '==', callerUid)
      .where('masterLeadId', '==', masterLeadId)
      .limit(1)
      .get();
    if (assignSnap.empty) {
      const err = new Error('Not authorized for this contact.');
      err.code = 'permission-denied';
      throw err;
    }
  }

  function isExcludedRealEstateFixture(doc = {}) {
    const idStr = String(doc.id || doc.masterLeadId || doc.assignmentId || '');
    const companyStr = String(doc.company || doc.firmName || '');
    if (idStr.startsWith('demo_lead_')) return true;
    if (/advisory\s+demo\s+holdings/i.test(companyStr)) return true;
    return false;
  }

  function hasRealEstatePropertySignal(doc = {}) {
    return (
      Number(doc.homeValue || doc.avmValue || doc.salePrice || 0) > 0 ||
      Boolean(String(doc.propertyAddress || '').trim()) ||
      Boolean(String(doc.propertyPid || '').trim())
    );
  }

  function _formatSeatProfile(poolData) {
    if (!poolData) return null;
    return {
      firmName: poolData.firmName || '',
      displayName: poolData.name || poolData.displayName || '',
      serviceStates: poolData.serviceStates || [],
      licensedStates: poolData.licensedStates || [],
      activeLeadCap: poolData.activeLeadCap || 25,
    };
  }

  async function _loadSeatProfileSafe(uid) {
    if (!uid) return null;
    try {
      const docRef = db?.collection?.('advisor_pool')?.doc?.(uid);
      if (!docRef || typeof docRef.get !== 'function') return null;
      const snap = await docRef.get().catch(() => null);
      if (!snap || !snap.exists) return null;
      const poolData = typeof snap.data === 'function' ? (snap.data() || {}) : {};
      return _formatSeatProfile(poolData);
    } catch (_) {
      return null;
    }
  }

  async function getLeadsForCaller({ callerUid, callerEmail, ids, advisorMode, vertical }) {
    const isOperator = isOperatorEmail(callerEmail);
    const requestedVertical = typeof vertical === 'string' ? vertical.trim().toLowerCase() : '';

    if (advisorMode || !Array.isArray(ids) || ids.length === 0) {
      const uid = callerUid;
      const [assignSnap, seatProfile] = await Promise.all([
        db.collection('lead_assignments')
          .where('ownerUid', '==', uid)
          .where('ownershipStatus', 'in', ['active', 'pending'])
          .limit(1000)
          .get(),
        _loadSeatProfileSafe(uid),
      ]);

      const matchingAssignDocs = requestedVertical === 'real_estate'
        ? assignSnap.docs.filter(d => {
            const a = d.data() || {};
            if (isExcludedRealEstateFixture({ id: d.id, ...a })) return false;
            const av = String(a.vertical || '').toLowerCase();
            return av === 'real_estate' || hasRealEstatePropertySignal(a);
          })
        : assignSnap.docs;

      if (isOperator && matchingAssignDocs.length < 10) {
        let rawDocs = [];
        if (requestedVertical === 'real_estate') {
          const [phoneSnap, emailSnap, baseSnap] = await Promise.all([
            db.collection('master_leads').where('vertical', '==', 'real_estate').where('phone', '>', '').limit(800).get().catch(() => ({ docs: [] })),
            db.collection('master_leads').where('vertical', '==', 'real_estate').where('email', '>', '').limit(200).get().catch(() => ({ docs: [] })),
            db.collection('master_leads').where('vertical', '==', 'real_estate').limit(1000).get(),
          ]);
          const byId = new Map();
          for (const snap of [phoneSnap, emailSnap, baseSnap]) {
            for (const d of snap.docs) {
              const docObj = { id: d.id, ...d.data() };
              if (isExcludedRealEstateFixture(docObj)) continue;
              if (!hasRealEstatePropertySignal(docObj)) continue;
              if (!byId.has(d.id)) byId.set(d.id, docObj);
            }
          }
          rawDocs = [...byId.values()]
            .sort((a, b) => {
              const phoneA = a.phone ? 1 : 0;
              const phoneB = b.phone ? 1 : 0;
              if (phoneB !== phoneA) return phoneB - phoneA;
              const specsA = (Number(a.sqft || 0) > 0 ? 2 : 0) + (a.email ? 1 : 0);
              const specsB = (Number(b.sqft || 0) > 0 ? 2 : 0) + (b.email ? 1 : 0);
              if (specsB !== specsA) return specsB - specsA;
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
          leads: opLeads,
          assignments: opAssignments,
          advisorMode: true,
          operatorView: true,
          count: opLeads.length,
          seatProfile,
        };
      }

      if (assignSnap.empty) {
        return { leads: [], assignments: [], advisorMode: true, count: 0, seatProfile };
      }

      const assignments = [];
      const masterLeadIds = [];
      assignSnap.docs.forEach(d => {
        const a = { assignmentId: d.id, ...d.data() };
        assignments.push(a);
        if (a.masterLeadId) masterLeadIds.push(a.masterLeadId);
      });

      const allLeads = await fetchMasterLeadsMap(db, masterLeadIds, 200);
      return {
        leads: Object.values(allLeads),
        assignments,
        advisorMode: true,
        count: assignSnap.size,
        seatProfile,
      };
    }

    const safeIds = ids.slice(0, 200);
    if (isOperator) {
      const leadsMap = await fetchMasterLeadsMap(db, safeIds, 200);
      return { leads: safeIds.map(id => leadsMap[id]).filter(Boolean), operator: true };
    }

    const assignSnap = await db.collection('lead_assignments')
      .where('ownerUid', '==', callerUid)
      .where('ownershipStatus', 'in', ['active', 'pending'])
      .limit(500)
      .get();

    const authorizedIds = new Set(assignSnap.docs.map(d => d.data().masterLeadId).filter(Boolean));
    const authorizedRequested = safeIds.filter(id => authorizedIds.has(id));
    if (!authorizedRequested.length) return { leads: [] };

    const leadsMap = await fetchMasterLeadsMap(db, authorizedRequested, 200);
    return { leads: authorizedRequested.map(id => leadsMap[id]).filter(Boolean) };
  }

  async function searchMasterLeads({ callerUid, callerEmail, query, vertical, limit = 50 }) {
    const isOperator = isOperatorEmail(callerEmail);
    const cleanQuery = typeof query === 'string' ? query.trim().slice(0, 100) : '';
    const lq = cleanQuery.toLowerCase();
    const qDigits = lq.replace(/\D/g, '');
    const maxResults = Math.max(1, Math.min(50, Number(limit) || 50));
    const requestedVertical = typeof vertical === 'string' ? vertical.trim().toLowerCase() : '';
    const scope = isOperator ? 'operator' : 'assigned';

    if (lq.length < 2) {
      return { leads: [], assignments: [], count: 0, totalScanned: 0, truncated: false, scope, backend: 'firestore' };
    }

    const matchesVertical = (lead) => {
      if (!requestedVertical || requestedVertical === 'all') return true;
      if (requestedVertical === 'real_estate' && isExcludedRealEstateFixture(lead)) return false;
      const v = String(lead.vertical || '').toLowerCase();
      const vs = Array.isArray(lead.verticals) ? lead.verticals.map(x => String(x || '').toLowerCase()) : [];
      if (v === requestedVertical || vs.includes(requestedVertical)) return true;
      if (requestedVertical === 'real_estate' && (lead.propertyAddress || lead.homeValue || lead.reNicheId)) return true;
      return false;
    };

    const matchesQuery = (lead) => {
      const fields = [
        lead.firstName,
        lead.lastName,
        lead.fullName,
        lead.email,
        lead.phone,
        lead.propertyAddress,
        lead.address,
        lead.city,
        lead.state,
        lead.zip,
        lead.company,
        lead.firmName,
        lead.coOwner,
        lead.coOwnerName,
        lead.niche,
        lead.nicheId,
        lead.reNicheId,
        lead.propertyPid,
      ];
      for (const val of fields) {
        if (val && String(val).toLowerCase().includes(lq)) return true;
      }
      if (qDigits.length >= 4 && lead.phone) {
        const pDigits = String(lead.phone).replace(/\D/g, '');
        if (pDigits.includes(qDigits)) return true;
      }
      return false;
    };

    const scoreLead = (a, b) => {
      const rankA = (a.email && a.phone ? 4 : (a.email || a.phone ? 2 : 0)) + (a.enrichmentStatus === 'enriched' ? 1 : 0);
      const rankB = (b.email && b.phone ? 4 : (b.email || b.phone ? 2 : 0)) + (b.enrichmentStatus === 'enriched' ? 1 : 0);
      if (rankB !== rankA) return rankB - rankA;
      const pDiff = Number(b.priorityScore || b.fitScore || 0) - Number(a.priorityScore || a.fitScore || 0);
      if (pDiff !== 0) return pDiff;
      return Number(b.homeValue || 0) - Number(a.homeValue || 0);
    };

    if (!isOperator) {
      const assignSnap = await db.collection('lead_assignments')
        .where('ownerUid', '==', callerUid)
        .where('ownershipStatus', 'in', ['active', 'pending'])
        .limit(1000)
        .get();

      if (assignSnap.empty) {
        return { leads: [], assignments: [], count: 0, totalScanned: 0, truncated: false, scope, backend: 'firestore' };
      }

      const assignmentsByLeadId = new Map();
      const leadIds = [];
      for (const d of assignSnap.docs) {
        const a = { assignmentId: d.id, ...d.data() };
        if (a.masterLeadId && !assignmentsByLeadId.has(a.masterLeadId)) {
          assignmentsByLeadId.set(a.masterLeadId, a);
          leadIds.push(a.masterLeadId);
        }
      }

      const allLeads = await fetchMasterLeadsMap(db, leadIds, 200);
      const matchedLeads = Object.values(allLeads)
        .filter(l => matchesVertical(l) && matchesQuery(l))
        .sort(scoreLead)
        .slice(0, maxResults);

      return {
        leads: matchedLeads,
        assignments: matchedLeads.map(l => assignmentsByLeadId.get(l.id)).filter(Boolean),
        count: matchedLeads.length,
        totalScanned: leadIds.length,
        truncated: false,
        scope,
        backend: 'firestore',
      };
    }

    const { PROPERTY_SPEC_FIELDS } = require('./property_specs');
    const SEARCH_SELECT_FIELDS = [
      'firstName', 'lastName', 'fullName', 'email', 'phone',
      'propertyAddress', 'address', 'city', 'state', 'zip',
      'company', 'firmName', 'coOwner', 'coOwnerName',
      'niche', 'nicheId', 'reNicheId', 'dealSide', 'propertyPid',
      'homeValue', 'estimatedAUM', 'assets', 'vertical', 'verticals',
      'priorityScore', 'fitScore', 'timingScore', 'status', 'enrichmentStatus',
      'lat', 'lng', 'coordsApproximate', 'title', 'source', 'signals',
      ...PROPERTY_SPEC_FIELDS,
    ];

    const PAGE_SIZE = 1000;
    const MAX_SCAN = 12000;
    let totalScanned = 0;
    let lastDoc = null;
    let exhausted = false;
    const collected = [];

    while (totalScanned < MAX_SCAN) {
      let baseQuery = db.collection('master_leads');
      if (requestedVertical === 'real_estate') {
        baseQuery = baseQuery.where('vertical', '==', 'real_estate');
      }
      if (typeof baseQuery.select === 'function') {
        baseQuery = baseQuery.select(...SEARCH_SELECT_FIELDS);
      }
      let pagedQuery = baseQuery.limit(PAGE_SIZE);
      if (lastDoc && typeof pagedQuery.startAfter === 'function') {
        pagedQuery = pagedQuery.startAfter(lastDoc);
      }

      const snap = await pagedQuery.get();
      const docs = snap?.docs || [];
      if (!docs.length) {
        exhausted = true;
        break;
      }
      totalScanned += docs.length;
      lastDoc = docs[docs.length - 1];

      for (const d of docs) {
        const data = { id: d.id, ...(typeof d.data === 'function' ? d.data() : d) };
        if (!data.firstName && !data.fullName && !data.company && !data.firmName) continue;
        if (matchesVertical(data) && matchesQuery(data)) {
          collected.push(data);
        }
      }

      if (docs.length < PAGE_SIZE || typeof baseQuery.startAfter !== 'function') {
        exhausted = true;
        break;
      }
      if (collected.length >= maxResults * 4) break;
    }

    const topLeads = collected.sort(scoreLead).slice(0, maxResults);
    const topAssignments = topLeads.map(data => ({
      assignmentId: data.id,
      masterLeadId: data.id,
      ownerUid: callerUid,
      ownershipStatus: 'active',
      status: data.status || 'New',
      priorityScore: data.priorityScore || data.fitScore || 75,
      ...(data.vertical ? { vertical: data.vertical } : {}),
      ...(data.verticals ? { verticals: data.verticals } : {}),
      ...(data.reNicheId ? { reNicheId: data.reNicheId } : {}),
      ...(data.dealSide ? { dealSide: data.dealSide } : {}),
      ...(data.coOwner ? { coOwner: data.coOwner } : {}),
      ...(data.propertyPid ? { propertyPid: data.propertyPid } : {}),
    }));

    return {
      leads: topLeads,
      assignments: topAssignments,
      count: topLeads.length,
      totalScanned,
      truncated: !exhausted && collected.length >= maxResults * 4,
      scope,
      operatorView: true,
      backend: 'firestore',
    };
  }

  async function getMasterLead(masterLeadId) {
    const snap = await db.collection('master_leads').doc(masterLeadId).get();
    return snap.exists ? { id: snap.id, ...snap.data() } : null;
  }

  async function patchMasterLead(masterLeadId, patch) {
    await db.collection('master_leads').doc(masterLeadId).update(patch);
  }

  async function loadUserCrmSecrets(uid) {
    const secretRef = db.collection('crm_secrets').doc(uid);
    const secretSnap = await secretRef.get();
    if (secretSnap.exists) return await _decryptSecrets(secretSnap.data() || {}, uid);

    const legacyRef = db.collection('users').doc(uid).collection('data').doc('crmIntegrations');
    const legacySnap = await legacyRef.get();
    if (!legacySnap.exists) return {};

    const data = legacySnap.data() || {};
    const stored = await _encryptSecrets(data, uid);
    await secretRef.set(stored, { merge: true });
    await legacyRef.delete().catch(() => {});
    return data;
  }

  async function saveUserCrmSecrets(uid, nextDoc) {
    const stored = await _encryptSecrets(nextDoc || {}, uid);
    await db.collection('crm_secrets').doc(uid).set(stored);
    await db.collection('users').doc(uid).collection('data').doc('crmIntegrations').delete().catch(() => {});
  }

  async function getClickAnalytics(uid) {
    const snap = await db.collection('users').doc(uid).collection('data').doc('clickAnalytics').get();
    return snap.exists ? (snap.data() || {}) : { handoffs: [] };
  }

  async function applyClickContractsWebhook(update) {
    const caRef = db.collection('users').doc(update.ownerUid).collection('data').doc('clickAnalytics');
    return db.runTransaction(async (tx) => {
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
  }

  async function logAudit(event, payload = {}) {
    await db.collection('routing_logs').add({
      event,
      ...payload,
      agentId: payload.agentId || 'RoutingOrchestrator_v1',
      timestamp: new Date().toISOString(),
    });
  }

  async function logFunnelEvent(payload = {}) {
    await db.collection('funnel_events').add({
      ...payload,
      ts: payload.ts || new Date().toISOString(),
    });
  }

  // ── Billing & Advisor Pool Parity ──────────────────────────────────────
  async function getAdvisorPoolDoc(uid) {
    if (!uid) return null;
    const snap = await db.collection('advisor_pool').doc(uid).get().catch(() => null);
    return snap?.exists ? { uid: snap.id, ...(snap.data() || {}) } : null;
  }

  async function setAdvisorStripeCustomerId(uid, customerId) {
    if (!uid || !customerId) return;
    const ref = db.collection('advisor_pool').doc(uid);
    const snap = await ref.get().catch(() => null);
    if (snap?.exists) {
      await ref.update({
        stripeCustomerId: customerId,
        updatedAt: new Date().toISOString(),
      }).catch(() => {});
    }
  }

  async function upsertAdvisorBilling({
    email,
    plan,
    activeLeadCap,
    stripeSessionId,
    stripeCustomerId,
    stripeSubscriptionId,
    subscriptionStatus,
    pendingRecord,
  }) {
    const cleanEmail = String(email || '').toLowerCase().trim();
    if (!cleanEmail) return { activeUpdated: 0, pendingUpserted: false };
    const now = new Date().toISOString();

    let activeUpdated = 0;
    const activeSnap = await db.collection('advisor_pool').where('email', '==', cleanEmail).limit(1).get().catch(() => ({ empty: true, docs: [] }));
    if (!activeSnap.empty) {
      await activeSnap.docs[0].ref.update({
        plan,
        activeLeadCap,
        stripeSessionId,
        ...(stripeCustomerId ? { stripeCustomerId } : {}),
        ...(stripeSubscriptionId ? { stripeSubscriptionId } : {}),
        subscriptionStatus,
        billingUpdatedAt: now,
        updatedAt: now,
      });
      activeUpdated = 1;
    }

    const existing = await db.collection('advisor_pool_pending')
      .where('email', '==', cleanEmail)
      .limit(1)
      .get();

    if (existing.empty) {
      await db.collection('advisor_pool_pending').doc(cleanEmail.replace('@', '_at_')).set({
        ...(pendingRecord || {}),
        email: cleanEmail,
        stripeSessionId,
        stripeCustomerId: stripeCustomerId || null,
        stripeSubscriptionId: stripeSubscriptionId || null,
        subscriptionStatus,
        plan,
        activeLeadCap,
        createdAt: now,
        updatedAt: now,
      });
    } else if (stripeCustomerId || stripeSubscriptionId) {
      await existing.docs[0].ref.update({
        ...(stripeCustomerId ? { stripeCustomerId } : {}),
        ...(stripeSubscriptionId ? { stripeSubscriptionId } : {}),
        subscriptionStatus,
        plan,
        activeLeadCap,
        updatedAt: now,
      });
    }

    return { activeUpdated, pendingUpserted: true };
  }

  async function updateBillingByStripeIds({ customerId, subscriptionId }, patch = {}) {
    let updated = 0;
    const targets = ['advisor_pool', 'advisor_pool_pending'];
    for (const col of targets) {
      const matchedRefs = new Map();
      if (customerId) {
        const snap = await db.collection(col).where('stripeCustomerId', '==', customerId).limit(5).get().catch(() => ({ docs: [] }));
        for (const d of (snap.docs || [])) matchedRefs.set(d.id, d.ref);
      }
      if (subscriptionId) {
        const snap = await db.collection(col).where('stripeSubscriptionId', '==', subscriptionId).limit(5).get().catch(() => ({ docs: [] }));
        for (const d of (snap.docs || [])) matchedRefs.set(d.id, d.ref);
      }
      for (const ref of matchedRefs.values()) {
        await ref.update(patch);
        updated++;
      }
    }
    return updated;
  }

  // ── Assignments CRUD Parity ────────────────────────────────────────────
  async function listAssignments({ callerUid, limit = 500 }) {
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 500));
    const snap = await db.collection('lead_assignments')
      .where('ownerUid', '==', callerUid)
      .where('ownershipStatus', 'in', ['active', 'pending'])
      .limit(safeLimit)
      .get();
    return (snap.docs || []).map(d => ({ assignmentId: d.id, ...(d.data() || {}) }));
  }

  async function createAssignment({ callerUid, callerEmail, data = {} }) {
    const isOperator = isOperatorEmail(callerEmail);
    if (!isOperator && data.masterLeadId) {
      const err = new Error('Direct masterLeadId assignment is forbidden; use routed leads.');
      err.code = 'permission-denied';
      throw err;
    }
    const now = new Date().toISOString();
    const record = {
      ...data,
      ownerUid: callerUid,
      ownershipStatus: 'active',
      assignedBy: 'saveAlAssignment_v2',
      status: String(data.status || 'new'),
      assignedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    if (!isOperator) delete record.masterLeadId;
    const ref = await db.collection('lead_assignments').add(record);
    return { assignmentId: ref.id, ...record };
  }

  async function updateAssignment({ callerUid, callerEmail, assignmentId, patch = {} }) {
    if (!assignmentId || typeof assignmentId !== 'string') {
      const err = new Error('assignmentId is required.');
      err.code = 'invalid-argument';
      throw err;
    }
    const ref = db.collection('lead_assignments').doc(assignmentId);
    const snap = await ref.get();
    if (!snap.exists) {
      const err = new Error('Assignment not found.');
      err.code = 'not-found';
      throw err;
    }
    const existing = snap.data() || {};
    if (!isOperatorEmail(callerEmail) && existing.ownerUid !== callerUid) {
      const err = new Error('Not authorized to modify this assignment.');
      err.code = 'permission-denied';
      throw err;
    }
    const safePatch = {};
    for (const key of ALLOWED_ASSIGNMENT_UPDATE_KEYS) {
      if (patch[key] !== undefined) safePatch[key] = patch[key];
    }
    if (Object.keys(safePatch).length === 0) {
      return { assignmentId: snap.id, ...existing };
    }
    safePatch.updatedAt = new Date().toISOString();
    await ref.update(safePatch);
    return { assignmentId: snap.id, ...existing, ...safePatch };
  }

  // ── Workspace, Settings & Outreach Outcomes Parity ─────────────────────
  async function getAdvisorSettings({ callerUid }) {
    const snap = await db.collection('advisor_settings').doc(callerUid).get().catch(() => null);
    if (!snap?.exists) return { bookingLink: null, activeVertical: null };
    const d = snap.data() || {};
    return {
      bookingLink: d.bookingLink || null,
      activeVertical: d.activeVertical || null,
      bookingLinkUpdatedAt: d.bookingLinkUpdatedAt || null,
      verticalUpdatedAt: d.verticalUpdatedAt || null,
      updatedAt: d.updatedAt || null,
    };
  }

  async function saveAdvisorSettings({ callerUid, data = {} }) {
    const now = new Date().toISOString();
    const patch = { updatedAt: now };
    if (typeof data.bookingLink === 'string') {
      patch.bookingLink = data.bookingLink.trim();
      patch.bookingLinkUpdatedAt = now;
    }
    if (typeof data.activeVertical === 'string' && data.activeVertical.trim()) {
      patch.activeVertical = data.activeVertical.trim();
      patch.verticalUpdatedAt = now;
    }
    await db.collection('advisor_settings').doc(callerUid).set(patch, { merge: true });
    return getAdvisorSettings({ callerUid });
  }

  async function getWorkspace({ callerUid }) {
    const docNames = [...ALLOWED_WORKSPACE_DOCS];
    const [snaps, settings, advisorPool] = await Promise.all([
      Promise.all(docNames.map(name => db.collection('users').doc(callerUid).collection('data').doc(name).get().catch(() => ({ exists: false })))),
      getAdvisorSettings({ callerUid }),
      getAdvisorPoolDoc(callerUid),
    ]);
    const docs = {};
    docNames.forEach((name, idx) => {
      docs[name] = snaps[idx]?.exists ? (snaps[idx].data() || null) : (name === 'nicheAnswers' ? {} : null);
    });
    return { advisorPool, settings, docs };
  }

  async function saveWorkspaceDoc({ callerUid, docName, data = {} }) {
    if (!ALLOWED_WORKSPACE_DOCS.has(docName)) {
      const err = new Error(`Unsupported workspace document: ${docName}`);
      err.code = 'invalid-argument';
      throw err;
    }
    const now = new Date().toISOString();
    await db.collection('users').doc(callerUid).collection('data').doc(docName).set({
      ...(data && typeof data === 'object' ? data : {}),
      updatedAt: now,
    }, { merge: true });

    if (docName === 'advisorProfile' && Array.isArray(data?.licensedStates)) {
      await db.collection('advisor_pool').doc(callerUid).set({
        licensedStates: data.licensedStates,
        serviceStates: computeServiceStates(data.licensedStates),
        ...(data.firmName ? { firmName: data.firmName } : {}),
        ...(Number.isFinite(Number(data.calendarCapacity)) ? { calendarCapacity: Number(data.calendarCapacity) } : {}),
        updatedAt: now,
      }, { merge: true }).catch(() => {});
    }

    return { ok: true, docName, updatedAt: now };
  }

  async function listOutreachOutcomes({ callerUid, limit = 100 }) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    const snap = await db.collection('outreach_outcomes')
      .where('advisorUid', '==', callerUid)
      .limit(safeLimit)
      .get();
    return (snap.docs || []).map(d => ({ id: d.id, ...(d.data() || {}) }));
  }

  async function createOutreachOutcome({ callerUid, data = {} }) {
    const now = new Date().toISOString();
    const record = {
      advisorUid: callerUid,
      prospectId: data.prospectId || null,
      nicheId: data.nicheId || null,
      channel: data.channel || null,
      stage: data.stage || null,
      angle: data.angle || null,
      variantChosen: data.variantChosen || null,
      editedBeforeSend: Boolean(data.editedBeforeSend),
      sent: Boolean(data.sent),
      outcome: data.outcome || null,
      replyType: null,
      replyClassification: null,
      timestamp: data.timestamp || now,
      createdAt: now,
    };
    const ref = await db.collection('outreach_outcomes').add(record);
    return { id: ref.id, ...record };
  }

  // ── Rate Limiting & TCPA / DNC Suppression ─────────────────────────────
  async function consumeRateLimit({ uid, action, bucket, limit }) {
    const docId = `${uid}__${action}__${bucket}`;
    const ref = db.collection('rate_limit_counters').doc(docId);
    const now = new Date().toISOString();
    if (typeof db.runTransaction === 'function') {
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const cur = snap?.exists ? Number(snap.data()?.count || 0) : 0;
        if (cur >= limit) {
          return { allowed: false, count: cur, limit, remaining: 0, bucket };
        }
        const next = cur + 1;
        tx.set(ref, { uid, action, bucket, count: next, updatedAt: now }, { merge: true });
        return { allowed: true, count: next, limit, remaining: Math.max(0, limit - next), bucket };
      });
    }
    const snap = await ref.get().catch(() => ({ exists: false }));
    const cur = snap?.exists ? Number(snap.data()?.count || 0) : 0;
    if (cur >= limit) return { allowed: false, count: cur, limit, remaining: 0, bucket };
    const next = cur + 1;
    await ref.set({ uid, action, bucket, count: next, updatedAt: now }, { merge: true });
    return { allowed: true, count: next, limit, remaining: Math.max(0, limit - next), bucket };
  }

  async function addSuppressionEntry({ callerUid, callerEmail, data = {} }) {
    const now = new Date().toISOString();
    const cleanPhone = typeof data.phone === 'string' ? data.phone.replace(/\D/g, '').slice(0, 20) : '';
    const cleanEmail = typeof data.email === 'string' ? data.email.trim().toLowerCase().slice(0, 200) : '';
    const record = {
      ownerUid: callerUid,
      ownerEmail: String(callerEmail || '').toLowerCase(),
      masterLeadId: typeof data.masterLeadId === 'string' && data.masterLeadId.trim() ? data.masterLeadId.trim() : null,
      prospectId: typeof data.prospectId === 'string' && data.prospectId.trim() ? data.prospectId.trim() : null,
      assignmentId: typeof data.assignmentId === 'string' && data.assignmentId.trim() ? data.assignmentId.trim() : null,
      phone: cleanPhone || null,
      email: cleanEmail || null,
      reason: String(data.reason || 'tcpa_opt_out').slice(0, 64),
      notes: typeof data.notes === 'string' ? data.notes.trim().slice(0, 500) : null,
      suppressedAt: now,
    };
    const ref = await db.collection('suppression_registry').add(record);

    if (record.assignmentId) {
      const aRef = db.collection('lead_assignments').doc(record.assignmentId);
      const aSnap = await aRef.get().catch(() => null);
      if (aSnap?.exists && (isOperatorEmail(callerEmail) || aSnap.data()?.ownerUid === callerUid)) {
        await aRef.update({
          status: 'Do Not Contact',
          advisorStatus: 'Do Not Contact',
          doNotContact: true,
          outcome: 'do_not_contact',
          updatedAt: now,
        }).catch(() => {});
      }
    }
    return { id: ref.id, ...record };
  }

  async function removeSuppressionEntry(args = {}) {
    const src = (args && typeof args.data === 'object' && args.data !== null) ? { ...args, ...args.data } : (args || {});
    const ownerUid = String(src.uid || src.callerUid || '').trim();
    const callerEmail = String(src.callerEmail || '').trim().toLowerCase();
    const isOperator = isOperatorEmail(callerEmail);
    const now = new Date().toISOString();

    const cleanId = typeof (src.suppressionId || src.id) === 'string' ? String(src.suppressionId || src.id).trim() : '';
    const cleanProspectId = typeof src.prospectId === 'string' && src.prospectId.trim() ? src.prospectId.trim() : null;
    const cleanMasterLeadId = typeof src.masterLeadId === 'string' && src.masterLeadId.trim() ? src.masterLeadId.trim() : null;
    const cleanAssignmentId = typeof src.assignmentId === 'string' && src.assignmentId.trim() ? src.assignmentId.trim() : null;
    const cleanPhone = typeof src.phone === 'string' ? src.phone.replace(/\D/g, '').slice(0, 20) : '';
    const cleanEmail = typeof src.email === 'string' ? src.email.trim().toLowerCase().slice(0, 200) : '';

    const hasTarget = Boolean(cleanId || cleanProspectId || cleanMasterLeadId || cleanAssignmentId || cleanPhone || cleanEmail);
    if (!hasTarget) {
      return { ok: true, removedCount: 0, removedIds: [], assignmentUpdated: false, masterLeadUpdated: false };
    }

    const candidateDocs = new Map();
    const supCol = db.collection('suppression_registry');

    if (cleanId) {
      const snap = await supCol.doc(cleanId).get().catch(() => null);
      if (snap?.exists) {
        candidateDocs.set(snap.id, { id: snap.id, data: snap.data() || {}, ref: snap.ref || supCol.doc(snap.id) });
      }
    }

    if (!isOperator) {
      if (ownerUid) {
        const snap = await supCol.where('ownerUid', '==', ownerUid).limit(500).get().catch(() => ({ docs: [] }));
        for (const d of (snap.docs || [])) {
          candidateDocs.set(d.id, { id: d.id, data: d.data() || {}, ref: d.ref || supCol.doc(d.id) });
        }
      }
    } else {
      const queries = [];
      if (ownerUid) queries.push(supCol.where('ownerUid', '==', ownerUid).limit(500).get().catch(() => ({ docs: [] })));
      if (cleanMasterLeadId) queries.push(supCol.where('masterLeadId', '==', cleanMasterLeadId).limit(100).get().catch(() => ({ docs: [] })));
      if (cleanProspectId) queries.push(supCol.where('prospectId', '==', cleanProspectId).limit(100).get().catch(() => ({ docs: [] })));
      if (cleanAssignmentId) queries.push(supCol.where('assignmentId', '==', cleanAssignmentId).limit(100).get().catch(() => ({ docs: [] })));
      if (cleanPhone) queries.push(supCol.where('phone', '==', cleanPhone).limit(100).get().catch(() => ({ docs: [] })));
      if (cleanEmail) queries.push(supCol.where('email', '==', cleanEmail).limit(100).get().catch(() => ({ docs: [] })));
      const snaps = await Promise.all(queries);
      for (const snap of snaps) {
        for (const d of (snap.docs || [])) {
          candidateDocs.set(d.id, { id: d.id, data: d.data() || {}, ref: d.ref || supCol.doc(d.id) });
        }
      }
    }

    const matchesEntry = (docId, d = {}) => {
      if (!isOperator && d.ownerUid !== ownerUid) return false;
      if (cleanId && docId === cleanId) return true;
      if (cleanProspectId && (d.prospectId === cleanProspectId || d.masterLeadId === cleanProspectId)) return true;
      if (cleanMasterLeadId && (d.masterLeadId === cleanMasterLeadId || d.prospectId === cleanMasterLeadId)) return true;
      if (cleanAssignmentId && d.assignmentId === cleanAssignmentId) return true;
      if (cleanPhone && d.phone && String(d.phone).replace(/\D/g, '') === cleanPhone) return true;
      if (cleanEmail && d.email && String(d.email).trim().toLowerCase() === cleanEmail) return true;
      return false;
    };

    const removedIds = [];
    const assignmentIdsToReset = new Set(cleanAssignmentId ? [cleanAssignmentId] : []);
    const masterLeadIdsToClear = new Set(cleanMasterLeadId ? [cleanMasterLeadId] : []);

    for (const [docId, item] of candidateDocs.entries()) {
      if (!matchesEntry(docId, item.data)) continue;
      const delRef = item.ref && typeof item.ref.delete === 'function' ? item.ref : supCol.doc(docId);
      if (typeof delRef.delete === 'function') {
        await delRef.delete();
      }
      removedIds.push(docId);
      if (item.data.assignmentId) assignmentIdsToReset.add(item.data.assignmentId);
      if (item.data.masterLeadId) masterLeadIdsToClear.add(item.data.masterLeadId);
    }

    const lookupLeadId = cleanMasterLeadId || cleanProspectId;
    if (assignmentIdsToReset.size === 0 && lookupLeadId && ownerUid) {
      const byMl = await db.collection('lead_assignments')
        .where('ownerUid', '==', ownerUid)
        .where('masterLeadId', '==', lookupLeadId)
        .limit(5)
        .get()
        .catch(() => ({ docs: [] }));
      for (const d of (byMl.docs || [])) assignmentIdsToReset.add(d.id);
      if (cleanProspectId) assignmentIdsToReset.add(cleanProspectId);
    }

    let assignmentUpdated = false;
    for (const aId of assignmentIdsToReset) {
      const aRef = db.collection('lead_assignments').doc(aId);
      const aSnap = await aRef.get().catch(() => null);
      if (aSnap?.exists) {
        const aData = aSnap.data() || {};
        if (isOperator || aData.ownerUid === ownerUid) {
          await aRef.update({
            status: 'New',
            advisorStatus: 'New',
            doNotContact: false,
            outcome: null,
            updatedAt: now,
          }).catch(() => {});
          assignmentUpdated = true;
          if (aData.masterLeadId) masterLeadIdsToClear.add(aData.masterLeadId);
        }
      }
    }

    let masterLeadUpdated = false;
    for (const mlId of masterLeadIdsToClear) {
      let canClearMaster = isOperator;
      if (!canClearMaster && ownerUid) {
        const ownSnap = await db.collection('lead_assignments')
          .where('ownerUid', '==', ownerUid)
          .where('masterLeadId', '==', mlId)
          .limit(1)
          .get()
          .catch(() => ({ empty: true, docs: [] }));
        canClearMaster = Boolean(ownSnap && !ownSnap.empty && (ownSnap.docs || []).length > 0);
      }
      if (canClearMaster) {
        const mlRef = db.collection('master_leads').doc(mlId);
        const mlSnap = await mlRef.get().catch(() => null);
        if (mlSnap?.exists) {
          await mlRef.update({
            doNotContact: false,
            suppressed: false,
            suppressionReason: null,
            updatedAt: now,
          }).catch(() => {});
          masterLeadUpdated = true;
        }
      }
    }

    await db.collection('routing_logs').add({
      event: 'suppression_cleared',
      type: 'suppression_cleared',
      ownerUid,
      callerEmail,
      prospectId: cleanProspectId,
      masterLeadId: cleanMasterLeadId,
      assignmentId: cleanAssignmentId,
      removedCount: removedIds.length,
      removedIds,
      assignmentUpdated,
      masterLeadUpdated,
      agentId: 'clearSuppressedContact_v1',
      timestamp: now,
    }).catch(() => {});

    return {
      ok: true,
      removedCount: removedIds.length,
      removedIds,
      assignmentUpdated,
      masterLeadUpdated,
    };
  }

  async function listSuppressionEntries({ callerUid, limit = 200 }) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 200));
    const snap = await db.collection('suppression_registry')
      .where('ownerUid', '==', callerUid)
      .limit(safeLimit)
      .get();
    return (snap.docs || []).map(d => ({ id: d.id, ...(d.data() || {}) }));
  }

  return {
    isOperatorEmail,
    verifyCallerLeadAccess,
    getLeadsForCaller,
    searchMasterLeads,
    getMasterLead,
    patchMasterLead,
    loadUserCrmSecrets,
    saveUserCrmSecrets,
    getClickAnalytics,
    applyClickContractsWebhook,
    logAudit,
    logFunnelEvent,
    getAdvisorPoolDoc,
    setAdvisorStripeCustomerId,
    upsertAdvisorBilling,
    updateBillingByStripeIds,
    listAssignments,
    createAssignment,
    updateAssignment,
    getWorkspace,
    saveWorkspaceDoc,
    getAdvisorSettings,
    saveAdvisorSettings,
    listOutreachOutcomes,
    createOutreachOutcome,
    consumeRateLimit,
    addSuppressionEntry,
    removeSuppressionEntry,
    listSuppressionEntries,
  };
}

module.exports = {
  DEFAULT_OPERATOR_ALLOWLIST,
  getAllDocsByRefs,
  fetchMasterLeadsMap,
  countQuery,
  createFirestoreRepository,
};
