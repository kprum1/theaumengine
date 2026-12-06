'use strict';

const { applyClickContractsStageUpdate } = require('../click_contracts');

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

function createFirestoreRepository(db, { operatorAllowlist = DEFAULT_OPERATOR_ALLOWLIST } = {}) {
  const allowlist = operatorAllowlist.map(e => String(e || '').toLowerCase());
  const isOperatorEmail = (email) => allowlist.includes(String(email || '').toLowerCase());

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

  async function getLeadsForCaller({ callerUid, callerEmail, ids, advisorMode, vertical }) {
    const isOperator = isOperatorEmail(callerEmail);
    const requestedVertical = typeof vertical === 'string' ? vertical.trim().toLowerCase() : '';

    if (advisorMode || !Array.isArray(ids) || ids.length === 0) {
      const uid = callerUid;
      const assignSnap = await db.collection('lead_assignments')
        .where('ownerUid', '==', uid)
        .where('ownershipStatus', 'in', ['active', 'pending'])
        .limit(1000)
        .get();

      if (isOperator && assignSnap.size < 10) {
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
              if (!byId.has(d.id)) byId.set(d.id, { id: d.id, ...d.data() });
            }
          }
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
          leads: opLeads,
          assignments: opAssignments,
          advisorMode: true,
          operatorView: true,
          count: opLeads.length,
        };
      }

      if (assignSnap.empty) {
        return { leads: [], assignments: [], advisorMode: true, count: 0 };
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
    if (secretSnap.exists) return secretSnap.data() || {};

    const legacyRef = db.collection('users').doc(uid).collection('data').doc('crmIntegrations');
    const legacySnap = await legacyRef.get();
    if (!legacySnap.exists) return {};

    const data = legacySnap.data() || {};
    await secretRef.set(data, { merge: true });
    await legacyRef.delete().catch(() => {});
    return data;
  }

  async function saveUserCrmSecrets(uid, nextDoc) {
    await db.collection('crm_secrets').doc(uid).set(nextDoc);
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

  return {
    isOperatorEmail,
    verifyCallerLeadAccess,
    getLeadsForCaller,
    getMasterLead,
    patchMasterLead,
    loadUserCrmSecrets,
    saveUserCrmSecrets,
    getClickAnalytics,
    applyClickContractsWebhook,
    logAudit,
    logFunnelEvent,
  };
}

module.exports = {
  DEFAULT_OPERATOR_ALLOWLIST,
  getAllDocsByRefs,
  fetchMasterLeadsMap,
  countQuery,
  createFirestoreRepository,
};
