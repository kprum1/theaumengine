'use strict';

const { applyClickContractsStageUpdate } = require('../click_contracts');
const { DEFAULT_OPERATOR_ALLOWLIST } = require('./firestore_repository');
const { computeServiceStates } = require('./routing_sharding');
const { createSecretsCipher } = require('./secrets_crypto');

const MASTER_LEAD_PATCH_COLUMN_MAP = {
  firstName:        'first_name',
  lastName:         'last_name',
  fullName:         'full_name',
  email:            'email',
  phone:            'phone',
  title:            'title',
  company:          'company',
  city:             'city',
  state:            'state',
  zip:              'zip',
  propertyAddress:  'property_address',
  propertyPid:      'property_pid',
  coOwner:          'co_owner',
  coOwnerName:      'co_owner',
  homeValue:        'home_value',
  estimatedAUM:     'estimated_aum',
  lat:              'lat',
  lng:              'lng',
  vertical:         'vertical',
  verticals:        'verticals',
  nicheId:          'niche_id',
  reNicheId:        're_niche_id',
  dealSide:         'deal_side',
  status:           'status',
  enrichmentStatus: 'enrichment_status',
  enrichmentSources:'enrichment_sources',
  ownershipStatus:  'ownership_status',
  currentOwnerUid:  'current_owner_uid',
  fitScore:         'fit_score',
  timingScore:      'timing_score',
  priorityScore:    'priority_score',
  source:           'source',
};

function _escapeLikePattern(str) {
  return String(str || '').replace(/[\\%_]/g, ch => `\\${ch}`);
}

function _rowToMasterLead(row) {
  if (!row) return null;
  const raw = (row.raw_payload && typeof row.raw_payload === 'object') ? row.raw_payload : {};
  const fullName = row.full_name || raw.fullName || [row.first_name, row.last_name].filter(Boolean).join(' ').trim();
  return {
    ...raw,
    id:                row.id,
    masterContactId:   raw.masterContactId || null,
    firstName:         row.first_name ?? raw.firstName ?? '',
    lastName:          row.last_name ?? raw.lastName ?? '',
    fullName,
    email:             row.email ?? raw.email ?? '',
    phone:             row.phone ?? raw.phone ?? '',
    title:             row.title ?? raw.title ?? '',
    company:           row.company ?? raw.company ?? '',
    city:              row.city ?? raw.city ?? '',
    state:             row.state ? String(row.state).trim() : (raw.state ?? ''),
    zip:               row.zip ?? raw.zip ?? '',
    propertyAddress:   row.property_address ?? raw.propertyAddress ?? '',
    propertyPid:       row.property_pid ?? raw.propertyPid ?? '',
    coOwner:           row.co_owner ?? raw.coOwner ?? raw.coOwnerName ?? '',
    homeValue:         row.home_value != null ? Number(row.home_value) : (raw.homeValue ?? 0),
    estimatedAUM:      row.estimated_aum ?? raw.estimatedAUM ?? '',
    lat:               row.lat != null ? Number(row.lat) : (raw.lat ?? null),
    lng:               row.lng != null ? Number(row.lng) : (raw.lng ?? null),
    coordsApproximate: Boolean(row.coords_approximate ?? raw.coordsApproximate),
    vertical:          row.vertical ?? raw.vertical ?? 'real_estate',
    verticals:         Array.isArray(row.verticals) ? row.verticals : (raw.verticals || [row.vertical || 'real_estate']),
    nicheId:           row.niche_id ?? raw.nicheId ?? '',
    reNicheId:         row.re_niche_id ?? raw.reNicheId ?? '',
    dealSide:          row.deal_side ?? raw.dealSide ?? 'Listing',
    status:            row.status ?? raw.status ?? 'New',
    enrichmentStatus:  row.enrichment_status ?? raw.enrichmentStatus ?? 'pending',
    enrichmentSources: Array.isArray(row.enrichment_sources) ? row.enrichment_sources : (raw.enrichmentSources || []),
    ownershipStatus:   row.ownership_status ?? raw.ownershipStatus ?? 'unassigned',
    currentOwnerUid:   row.current_owner_uid ?? raw.currentOwnerUid ?? null,
    fitScore:          row.fit_score != null ? Number(row.fit_score) : (raw.fitScore ?? null),
    timingScore:       row.timing_score != null ? Number(row.timing_score) : (raw.timingScore ?? null),
    priorityScore:     row.priority_score != null ? Number(row.priority_score) : (raw.priorityScore ?? null),
    signals:           row.signals ?? raw.signals ?? [],
    reasonCodes:       Array.isArray(row.reason_codes) ? row.reason_codes : (raw.reasonCodes || []),
    source:            row.source ?? raw.source ?? 'Click Contacts',
    updatedAt:         row.updated_at ? new Date(row.updated_at).toISOString() : (raw.updatedAt || null),
  };
}

function _rowToAssignment(row) {
  if (!row) return null;
  return {
    assignmentId:    row.id,
    masterLeadId:    row.master_lead_id,
    ownerUid:        row.owner_uid,
    ownershipStatus: row.ownership_status || 'active',
    status:          row.status || 'New',
    advisorStatus:   row.advisor_status || null,
    outcome:         row.outcome || null,
    replyType:       row.reply_type || null,
    replyOutcome:    row.reply_outcome || null,
    priorityScore:   row.priority_score != null ? Number(row.priority_score) : null,
    slaDeadline:     row.sla_deadline ? new Date(row.sla_deadline).toISOString() : null,
    assignedAt:      row.assigned_at ? new Date(row.assigned_at).toISOString() : null,
    updatedAt:       row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

function createPostgresRepository(
  pgPool,
  {
    operatorAllowlist = DEFAULT_OPERATOR_ALLOWLIST,
    env = process.env,
    encryptSecrets = null,
    decryptSecrets = null,
  } = {}
) {
  if (!pgPool || typeof pgPool.query !== 'function') {
    throw new Error('createPostgresRepository requires a pg Pool with .query()');
  }
  const defaultCipher = (!encryptSecrets || !decryptSecrets) ? createSecretsCipher(env) : null;
  const _encryptSecrets = encryptSecrets || ((doc, uid) => defaultCipher.encrypt(doc, uid));
  const _decryptSecrets = decryptSecrets || ((doc, uid) => defaultCipher.decrypt(doc, uid));

  const allowlist = operatorAllowlist.map(e => String(e || '').toLowerCase());
  const isOperatorEmail = (email) => allowlist.includes(String(email || '').toLowerCase());

  async function verifyCallerLeadAccess(callerUid, callerEmail, masterLeadId) {
    if (!masterLeadId || typeof masterLeadId !== 'string') return;
    if (isOperatorEmail(callerEmail)) return;
    const res = await pgPool.query(
      `SELECT 1 FROM lead_assignments
       WHERE owner_uid = $1 AND master_lead_id = $2
       LIMIT 1`,
      [callerUid, masterLeadId]
    );
    if (!res.rows || res.rows.length === 0) {
      const err = new Error('Not authorized for this contact.');
      err.code = 'permission-denied';
      throw err;
    }
  }

  function _synthOperatorAssignments(leads, callerUid) {
    return leads.map(data => ({
      assignmentId:    data.id,
      masterLeadId:    data.id,
      ownerUid:        callerUid,
      ownershipStatus: 'active',
      status:          data.status || 'New',
      priorityScore:   data.priorityScore || data.fitScore || 75,
      ...(data.vertical ? { vertical: data.vertical } : {}),
      ...(data.verticals ? { verticals: data.verticals } : {}),
      ...(data.reNicheId ? { reNicheId: data.reNicheId } : {}),
      ...(data.dealSide ? { dealSide: data.dealSide } : {}),
      ...(data.coOwner ? { coOwner: data.coOwner } : {}),
      ...(data.propertyPid ? { propertyPid: data.propertyPid } : {}),
    }));
  }

  async function getLeadsForCaller({ callerUid, callerEmail, ids, advisorMode, vertical }) {
    const isOperator = isOperatorEmail(callerEmail);
    const requestedVertical = typeof vertical === 'string' ? vertical.trim().toLowerCase() : '';

    if (advisorMode || !Array.isArray(ids) || ids.length === 0) {
      const assignRes = await pgPool.query(
        `SELECT la.*, ml.id AS ml_exists,
                ml.first_name, ml.last_name, ml.full_name, ml.email, ml.phone,
                ml.title, ml.company, ml.city, ml.state, ml.zip,
                ml.property_address, ml.property_pid, ml.co_owner, ml.home_value,
                ml.estimated_aum, ml.lat, ml.lng, ml.coords_approximate,
                ml.vertical, ml.verticals, ml.niche_id, ml.re_niche_id, ml.deal_side,
                ml.status AS ml_status, ml.enrichment_status, ml.enrichment_sources,
                ml.ownership_status AS ml_ownership_status, ml.current_owner_uid,
                ml.fit_score, ml.timing_score, ml.priority_score AS ml_priority_score,
                ml.signals, ml.reason_codes, ml.raw_payload, ml.source, ml.updated_at AS ml_updated_at
         FROM lead_assignments la
         LEFT JOIN master_leads ml ON ml.id = la.master_lead_id
         WHERE la.owner_uid = $1
           AND la.ownership_status IN ('active', 'pending')
         ORDER BY la.assigned_at DESC
         LIMIT 1000`,
        [callerUid]
      );

      const assignRows = assignRes.rows || [];

      if (isOperator && assignRows.length < 10) {
        let opSql;
        let opParams;
        if (requestedVertical === 'real_estate') {
          opSql = `
            SELECT * FROM master_leads
            WHERE LOWER(COALESCE(vertical, '')) = 'real_estate'
            ORDER BY
              ((CASE WHEN NULLIF(email, '') IS NOT NULL AND NULLIF(phone, '') IS NOT NULL THEN 4
                     WHEN NULLIF(email, '') IS NOT NULL OR NULLIF(phone, '') IS NOT NULL THEN 2
                     ELSE 0 END)
               + (CASE WHEN enrichment_status = 'enriched' THEN 1 ELSE 0 END)) DESC,
              COALESCE(home_value, 0) DESC
            LIMIT 1000`;
          opParams = [];
        } else {
          opSql = `
            SELECT * FROM master_leads
            WHERE enrichment_status = 'enriched'
            ORDER BY COALESCE(priority_score, fit_score, 0) DESC, updated_at DESC
            LIMIT 1000`;
          opParams = [];
        }
        const opRes = await pgPool.query(opSql, opParams);
        const opLeads = (opRes.rows || [])
          .map(_rowToMasterLead)
          .filter(data => data && (data.firstName || data.fullName || data.company || data.firmName));

        return {
          leads: opLeads,
          assignments: _synthOperatorAssignments(opLeads, callerUid),
          advisorMode: true,
          operatorView: true,
          count: opLeads.length,
        };
      }

      if (!assignRows.length) {
        return { leads: [], assignments: [], advisorMode: true, count: 0 };
      }

      const assignments = assignRows.map(_rowToAssignment);
      const leadMap = new Map();
      for (const r of assignRows) {
        if (r.ml_exists && !leadMap.has(r.master_lead_id)) {
          leadMap.set(
            r.master_lead_id,
            _rowToMasterLead({
              ...r,
              id: r.master_lead_id,
              status: r.ml_status,
              ownership_status: r.ml_ownership_status,
              priority_score: r.ml_priority_score,
              updated_at: r.ml_updated_at,
            })
          );
        }
      }

      return {
        leads: [...leadMap.values()],
        assignments,
        advisorMode: true,
        count: assignments.length,
      };
    }

    const safeIds = ids.slice(0, 200);
    if (!safeIds.length) return { leads: [] };

    if (isOperator) {
      const res = await pgPool.query(
        `SELECT * FROM master_leads WHERE id = ANY($1::text[])`,
        [safeIds]
      );
      const byId = new Map((res.rows || []).map(r => [r.id, _rowToMasterLead(r)]));
      return { leads: safeIds.map(id => byId.get(id)).filter(Boolean), operator: true };
    }

    const res = await pgPool.query(
      `SELECT ml.*
       FROM lead_assignments la
       INNER JOIN master_leads ml ON ml.id = la.master_lead_id
       WHERE la.owner_uid = $1
         AND la.ownership_status IN ('active', 'pending')
         AND la.master_lead_id = ANY($2::text[])`,
      [callerUid, safeIds]
    );
    const byId = new Map((res.rows || []).map(r => [r.id, _rowToMasterLead(r)]));
    return { leads: safeIds.map(id => byId.get(id)).filter(Boolean) };
  }

  async function searchMasterLeads({ callerUid, callerEmail, query, vertical, limit = 50 }) {
    const isOperator = isOperatorEmail(callerEmail);
    const cleanQuery = typeof query === 'string' ? query.trim().slice(0, 100) : '';
    const maxResults = Math.max(1, Math.min(50, Number(limit) || 50));
    const requestedVertical = typeof vertical === 'string' ? vertical.trim().toLowerCase() : '';
    const scope = isOperator ? 'operator' : 'assigned';

    if (cleanQuery.length < 2) {
      return { leads: [], assignments: [], count: 0, totalScanned: 0, truncated: false, scope, backend: 'postgres' };
    }

    const likePattern = `%${_escapeLikePattern(cleanQuery.toLowerCase())}%`;
    const qDigits = cleanQuery.replace(/\D/g, '');
    const params = [likePattern];

    const searchClauses = [
      `LOWER(COALESCE(ml.first_name, '')) LIKE $1 ESCAPE '\\'`,
      `LOWER(COALESCE(ml.last_name, '')) LIKE $1 ESCAPE '\\'`,
      `LOWER(COALESCE(ml.full_name, '')) LIKE $1 ESCAPE '\\'`,
      `LOWER(COALESCE(ml.email, '')) LIKE $1 ESCAPE '\\'`,
      `LOWER(COALESCE(ml.phone, '')) LIKE $1 ESCAPE '\\'`,
      `LOWER(COALESCE(ml.property_address, '')) LIKE $1 ESCAPE '\\'`,
      `LOWER(COALESCE(ml.city, '')) LIKE $1 ESCAPE '\\'`,
      `LOWER(COALESCE(ml.state, '')) LIKE $1 ESCAPE '\\'`,
      `LOWER(COALESCE(ml.zip, '')) LIKE $1 ESCAPE '\\'`,
      `LOWER(COALESCE(ml.company, '')) LIKE $1 ESCAPE '\\'`,
      `LOWER(COALESCE(ml.co_owner, '')) LIKE $1 ESCAPE '\\'`,
      `LOWER(COALESCE(ml.niche_id, '')) LIKE $1 ESCAPE '\\'`,
      `LOWER(COALESCE(ml.re_niche_id, '')) LIKE $1 ESCAPE '\\'`,
      `LOWER(COALESCE(ml.property_pid, '')) LIKE $1 ESCAPE '\\'`,
    ];

    if (qDigits.length >= 4) {
      params.push(`%${_escapeLikePattern(qDigits)}%`);
      searchClauses.push(`REGEXP_REPLACE(COALESCE(ml.phone, ''), '[^0-9]', '', 'g') LIKE $${params.length} ESCAPE '\\'`);
    }

    const whereParts = [`(${searchClauses.join(' OR ')})`];

    if (requestedVertical && requestedVertical !== 'all') {
      params.push(requestedVertical);
      whereParts.push(`(LOWER(COALESCE(ml.vertical, '')) = $${params.length} OR $${params.length} = ANY(COALESCE(ml.verticals, ARRAY[]::TEXT[])))`);
    }

    if (isOperator) {
      params.push(maxResults);
      const sql = `
        SELECT ml.*, COUNT(*) OVER()::int AS _total_matches
        FROM master_leads ml
        WHERE ${whereParts.join(' AND ')}
        ORDER BY
          ((CASE WHEN NULLIF(ml.email, '') IS NOT NULL AND NULLIF(ml.phone, '') IS NOT NULL THEN 4
                 WHEN NULLIF(ml.email, '') IS NOT NULL OR NULLIF(ml.phone, '') IS NOT NULL THEN 2
                 ELSE 0 END)
           + (CASE WHEN ml.enrichment_status = 'enriched' THEN 1 ELSE 0 END)) DESC,
          COALESCE(ml.priority_score, ml.fit_score, 0) DESC,
          COALESCE(ml.home_value, 0) DESC
        LIMIT $${params.length}`;
      const res = await pgPool.query(sql, params);
      const rows = res.rows || [];
      const topLeads = rows.map(_rowToMasterLead);
      const totalMatched = rows[0]?._total_matches != null ? Number(rows[0]._total_matches) : topLeads.length;
      return {
        leads: topLeads,
        assignments: _synthOperatorAssignments(topLeads, callerUid),
        count: topLeads.length,
        totalScanned: totalMatched,
        truncated: totalMatched > topLeads.length,
        scope,
        operatorView: true,
        backend: 'postgres',
      };
    }

    params.push(callerUid);
    const uidParam = `$${params.length}`;
    params.push(maxResults);
    const limitParam = `$${params.length}`;

    const res = await pgPool.query(
      `SELECT ml.*, la.id AS assign_id, la.owner_uid AS assign_owner_uid,
              la.ownership_status AS assign_ownership_status, la.status AS assign_status,
              la.advisor_status AS assign_advisor_status, la.priority_score AS assign_priority_score,
              la.assigned_at AS assign_assigned_at, la.updated_at AS assign_updated_at
       FROM lead_assignments la
       INNER JOIN master_leads ml ON ml.id = la.master_lead_id
       WHERE la.owner_uid = ${uidParam}
         AND la.ownership_status IN ('active', 'pending')
         AND ${whereParts.join(' AND ')}
       ORDER BY COALESCE(ml.priority_score, ml.fit_score, 0) DESC, COALESCE(ml.home_value, 0) DESC
       LIMIT ${limitParam}`,
      params
    );

    const rows = res.rows || [];
    const leads = rows.map(_rowToMasterLead);
    const assignments = rows.map(r => _rowToAssignment({
      id: r.assign_id,
      master_lead_id: r.id,
      owner_uid: r.assign_owner_uid,
      ownership_status: r.assign_ownership_status,
      status: r.assign_status,
      advisor_status: r.assign_advisor_status,
      priority_score: r.assign_priority_score,
      assigned_at: r.assign_assigned_at,
      updated_at: r.assign_updated_at,
    }));

    return {
      leads,
      assignments,
      count: leads.length,
      totalScanned: leads.length,
      truncated: false,
      scope,
      backend: 'postgres',
    };
  }

  async function getMasterLead(masterLeadId) {
    const res = await pgPool.query('SELECT * FROM master_leads WHERE id = $1 LIMIT 1', [masterLeadId]);
    return res.rows?.[0] ? _rowToMasterLead(res.rows[0]) : null;
  }

  async function patchMasterLead(masterLeadId, patch = {}) {
    const setClauses = [];
    const params = [];
    const extraRaw = {};

    for (const [key, val] of Object.entries(patch || {})) {
      if (val === undefined) continue;
      const col = MASTER_LEAD_PATCH_COLUMN_MAP[key];
      if (col) {
        params.push(val);
        setClauses.push(`${col} = $${params.length}`);
      } else {
        extraRaw[key] = val;
      }
    }

    if (Object.keys(extraRaw).length > 0) {
      params.push(JSON.stringify(extraRaw));
      setClauses.push(`raw_payload = COALESCE(raw_payload, '{}'::jsonb) || $${params.length}::jsonb`);
    }

    params.push(new Date().toISOString());
    setClauses.push(`updated_at = $${params.length}`);

    params.push(masterLeadId);
    await pgPool.query(
      `UPDATE master_leads SET ${setClauses.join(', ')} WHERE id = $${params.length}`,
      params
    );
  }

  async function loadUserCrmSecrets(uid) {
    const res = await pgPool.query('SELECT secrets FROM crm_secrets WHERE uid = $1 LIMIT 1', [uid]);
    if (!res.rows || res.rows.length === 0) return {};
    return await _decryptSecrets(res.rows[0].secrets || {}, uid);
  }

  async function saveUserCrmSecrets(uid, nextDoc) {
    const stored = await _encryptSecrets(nextDoc || {}, uid);
    const now = new Date().toISOString();
    await pgPool.query(
      `INSERT INTO crm_secrets (uid, secrets, updated_at)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (uid) DO UPDATE SET secrets = EXCLUDED.secrets, updated_at = EXCLUDED.updated_at`,
      [uid, JSON.stringify(stored || {}), now]
    );
  }

  async function getClickAnalytics(uid) {
    const res = await pgPool.query('SELECT handoffs FROM click_analytics WHERE uid = $1 LIMIT 1', [uid]);
    return res.rows?.[0] ? { handoffs: res.rows[0].handoffs || [] } : { handoffs: [] };
  }

  async function applyClickContractsWebhook(update) {
    if (typeof pgPool.connect !== 'function') {
      const ca = await getClickAnalytics(update.ownerUid);
      const applied = applyClickContractsStageUpdate(ca.handoffs || [], update);
      if (!applied.matched) return { matched: false };
      await pgPool.query(
        `INSERT INTO click_analytics (uid, handoffs, updated_at)
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (uid) DO UPDATE SET handoffs = EXCLUDED.handoffs, updated_at = EXCLUDED.updated_at`,
        [update.ownerUid, JSON.stringify(applied.handoffs), new Date().toISOString()]
      );
      return { matched: true, updatedRecord: applied.updatedRecord };
    }

    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      const snapRes = await client.query(
        'SELECT handoffs FROM click_analytics WHERE uid = $1 FOR UPDATE',
        [update.ownerUid]
      );
      const existing = snapRes.rows?.[0]?.handoffs || [];
      const applied = applyClickContractsStageUpdate(existing, update);
      if (!applied.matched) {
        await client.query('ROLLBACK');
        return { matched: false };
      }

      await client.query(
        `INSERT INTO click_analytics (uid, handoffs, updated_at)
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (uid) DO UPDATE SET handoffs = EXCLUDED.handoffs, updated_at = EXCLUDED.updated_at`,
        [update.ownerUid, JSON.stringify(applied.handoffs), new Date().toISOString()]
      );
      await client.query('COMMIT');
      return { matched: true, updatedRecord: applied.updatedRecord };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function logAudit(event, payload = {}) {
    await pgPool.query(
      `INSERT INTO routing_logs (event, agent_id, owner_uid, payload, ts)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [
        event,
        payload.agentId || 'RoutingOrchestrator_v1',
        payload.ownerUid || null,
        JSON.stringify(payload || {}),
        payload.timestamp || new Date().toISOString(),
      ]
    );
  }

  async function logFunnelEvent(payload = {}) {
    await pgPool.query(
      `INSERT INTO funnel_events (advisor_uid, event, app, payload, ts)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [
        payload.advisorUid || null,
        payload.event || 'unknown',
        payload.app || 'click-contacts',
        JSON.stringify(payload || {}),
        payload.ts || new Date().toISOString(),
      ]
    );
  }

  async function loadRoutingPoolForStates(leadStates = []) {
    const terms = [...new Set([...(leadStates || []).map(s => String(s || '').trim().toUpperCase()).filter(Boolean), 'ALL'])];
    const res = await pgPool.query(
      `SELECT uid, email, app, vertical, firm_name, niche_ids, licensed_states,
              service_states, target_aum_bands, active_lead_cap, active_lead_count,
              calendar_capacity, cap_policy, eligible_for_routing
       FROM advisor_pool
       WHERE eligible_for_routing = TRUE
         AND (service_states && $1::text[] OR COALESCE(array_length(service_states, 1), 0) = 0)`,
      [terms]
    );
    return (res.rows || []).map(r => ({
      uid: r.uid,
      data: {
        uid: r.uid,
        email: r.email,
        app: r.app,
        vertical: r.vertical,
        firmName: r.firm_name,
        nicheIds: r.niche_ids || [],
        licensedStates: r.licensed_states || [],
        serviceStates: (Array.isArray(r.service_states) && r.service_states.length)
          ? r.service_states
          : computeServiceStates(r.licensed_states),
        targetAUMBands: r.target_aum_bands || [],
        activeLeadCap: r.active_lead_cap ?? 25,
        activeLeadCount: r.active_lead_count ?? 0,
        calendarCapacity: r.calendar_capacity ?? 8,
        capPolicy: r.cap_policy || 'hard',
        eligibleForRouting: Boolean(r.eligible_for_routing),
      },
    }));
  }

  return {
    backend: 'postgres',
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
    loadRoutingPoolForStates,
  };
}

module.exports = {
  MASTER_LEAD_PATCH_COLUMN_MAP,
  _escapeLikePattern,
  _rowToMasterLead,
  _rowToAssignment,
  createPostgresRepository,
};
