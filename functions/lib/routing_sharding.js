'use strict';

const ADVISOR_SELECT_FIELDS = [
  'vertical',
  'verticals',
  'nicheIds',
  'licensedStates',
  'serviceStates',
  'activeLeadCap',
  'capPolicy',
  'targetAUMBands',
  'firmName',
  'activeLeadCount',
];

function computeServiceStates(licensedStates) {
  if (!Array.isArray(licensedStates) || licensedStates.length === 0) {
    return ['ALL'];
  }
  const normalized = [];
  const seen = new Set();
  for (const raw of licensedStates) {
    const code = String(raw || '').trim().toUpperCase();
    if (!code) continue;
    if (code === 'ALL' || code === 'NATIONAL' || code === 'US' || code === '*') {
      return ['ALL'];
    }
    const clean = code.slice(0, 2);
    if (clean.length === 2 && !seen.has(clean)) {
      seen.add(clean);
      normalized.push(clean);
    }
  }
  if (!normalized.length || normalized.length >= 50) {
    return ['ALL'];
  }
  normalized.sort();
  return normalized;
}

function extractQueueLeadStates(leadsMap = {}) {
  const seen = new Set();
  for (const lead of Object.values(leadsMap || {})) {
    const st = String(lead?.state || '').trim().toUpperCase().slice(0, 2);
    if (st.length === 2) seen.add(st);
  }
  return [...seen].sort();
}

function buildStateShardIndex(poolDocs = []) {
  const byState = new Map();
  const globalDocs = [];

  for (const entry of poolDocs) {
    const ap = entry?.data || {};
    const effectiveStates = Array.isArray(ap.serviceStates) && ap.serviceStates.length
      ? ap.serviceStates.map(s => String(s || '').trim().toUpperCase()).filter(Boolean)
      : computeServiceStates(ap.licensedStates);

    if (effectiveStates.includes('ALL')) {
      globalDocs.push(entry);
      continue;
    }
    for (const st of effectiveStates) {
      if (!byState.has(st)) byState.set(st, []);
      byState.get(st).push(entry);
    }
  }

  return { byState, globalDocs };
}

function getCandidateAdvisorsForLead(routingContext, leadState) {
  const st = String(leadState || '').trim().toUpperCase().slice(0, 2);
  const idx = routingContext?.stateShardIndex;
  if (!idx) return routingContext?.poolDocs || [];
  if (!st) return [...idx.globalDocs];
  const stateMatches = idx.byState.get(st) || [];
  if (!stateMatches.length) return idx.globalDocs;
  if (!idx.globalDocs.length) return stateMatches;
  const seen = new Set();
  const combined = [];
  for (const entry of [...stateMatches, ...idx.globalDocs]) {
    if (!seen.has(entry.uid)) {
      seen.add(entry.uid);
      combined.push(entry);
    }
  }
  return combined;
}

async function queryShardedAdvisorPool(db, leadStates = [], { forceStateShards = false } = {}) {
  let useShards = forceStateShards || String(process.env.ROUTING_SHARD_BY_STATE || '').toLowerCase() === 'true';

  if (!useShards && typeof db.collection === 'function') {
    try {
      const shardMetaSnap = await db.collection('meta').doc('routing_shards').get();
      if (shardMetaSnap?.exists && shardMetaSnap.data()?.serviceStatesBackfilled === true) {
        useShards = true;
      }
    } catch (_) {}
  }

  let poolDocs = [];
  let shardedQueryUsed = false;

  if (useShards && Array.isArray(leadStates) && leadStates.length > 0) {
    try {
      const seenUids = new Set();
      const CHUNK = 29; // leave 1 slot for 'ALL' within Firestore's 30-item array-contains-any limit
      const batches = [];
      for (let i = 0; i < leadStates.length; i += CHUNK) {
        batches.push([...leadStates.slice(i, i + CHUNK), 'ALL']);
      }
      const snaps = await Promise.all(
        batches.map(terms =>
          db.collection('advisor_pool')
            .where('eligibleForRouting', '==', true)
            .where('serviceStates', 'array-contains-any', terms)
            .select(...ADVISOR_SELECT_FIELDS)
            .get()
        )
      );
      for (const snap of snaps) {
        for (const d of (snap?.docs || [])) {
          if (!seenUids.has(d.id)) {
            seenUids.add(d.id);
            poolDocs.push({ uid: d.id, data: d.data() || {} });
          }
        }
      }
      shardedQueryUsed = true;
    } catch (err) {
      console.warn('[RoutingSharding] Falling back to full projected advisor_pool query:', err?.message || err);
      poolDocs = [];
      shardedQueryUsed = false;
    }
  }

  if (!shardedQueryUsed) {
    const poolSnap = await db.collection('advisor_pool')
      .where('eligibleForRouting', '==', true)
      .select(...ADVISOR_SELECT_FIELDS)
      .get();
    poolDocs = (poolSnap?.docs || []).map(d => ({ uid: d.id, data: d.data() || {} }));
  }

  return {
    poolDocs,
    shardedQueryUsed,
    stateShardIndex: buildStateShardIndex(poolDocs),
  };
}

module.exports = {
  ADVISOR_SELECT_FIELDS,
  computeServiceStates,
  extractQueueLeadStates,
  buildStateShardIndex,
  getCandidateAdvisorsForLead,
  queryShardedAdvisorPool,
};
