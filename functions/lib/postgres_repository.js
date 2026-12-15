'use strict';

const crypto = require('crypto');
const { applyClickContractsStageUpdate } = require('../click_contracts');
const { DEFAULT_OPERATOR_ALLOWLIST } = require('./firestore_repository');
const { computeServiceStates } = require('./routing_sharding');
const { createSecretsCipher } = require('./secrets_crypto');

const PROPERTY_SPEC_COLUMN_MAP = {
  sqft:                      'sqft',
  beds:                      'beds',
  baths:                     'baths',
  stories:                   'stories',
  garageSpaces:              'garage_spaces',
  buildYear:                 'build_year',
  lotSqFt:                   'lot_sqft',
  lotAcres:                  'lot_acres',
  propertyType:              'property_type',
  landValue:                 'land_value',
  buildingValue:             'building_value',
  annualTax:                 'annual_tax',
  taxDelinquentYear:         'tax_delinquent_year',
  salePrice:                 'sale_price',
  saleDate:                  'sale_date',
  saleDeedType:              'sale_deed_type',
  yearsOwned:                'years_owned',
  homesteadStatus:           'homestead_status',
  ownerOccupied:             'owner_occupied',
  subdivision:               'subdivision',
  schoolDistrict:            'school_district',
  estimatedEquity:           'estimated_equity',
  equityPercent:             'equity_percent',
  openMortgageBalance:       'open_mortgage_balance',
  avmValue:                  'avm_value',
  propertyDetailsSource:     'property_details_source',
  propertyDetailsEnrichedAt: 'property_details_enriched_at',
};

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
  coordsApproximate:'coords_approximate',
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
  signals:          'signals',
  reasonCodes:      'reason_codes',
  source:           'source',
  ...PROPERTY_SPEC_COLUMN_MAP,
};

const ALLOWED_WORKSPACE_DOCS = new Set([
  'nicheProfile',
  'nicheAnswers',
  'icpConfig',
  'advisorProfile',
  'notes',
  'weeklyCommitments',
  'clickAnalytics',
]);

const ALLOWED_ASSIGNMENT_UPDATE_FIELDS = {
  status:        'status',
  advisorStatus: 'advisor_status',
  outcome:       'outcome',
  replyType:     'reply_type',
  replyOutcome:  'reply_outcome',
  notes:         'notes',
};

function _escapeLikePattern(str) {
  return String(str || '').replace(/[\\%_]/g, ch => `\\${ch}`);
}

function _numOrNull(v, fallback = null) {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function _isoOrNull(v, fallback = null) {
  if (!v) return fallback;
  if (typeof v === 'string') return v;
  try {
    return new Date(v).toISOString();
  } catch (_) {
    return fallback;
  }
}

function _rowToMasterLead(row) {
  if (!row) return null;
  const raw = (row.raw_payload && typeof row.raw_payload === 'object') ? row.raw_payload : {};
  const fullName = row.full_name || raw.fullName || [row.first_name, row.last_name].filter(Boolean).join(' ').trim();

  const out = {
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
    updatedAt:         _isoOrNull(row.updated_at, raw.updatedAt || null),
  };

  // Canonical 27 Real Estate Property Specs
  const sqft = _numOrNull(row.sqft, _numOrNull(raw.sqft));
  if (sqft != null) out.sqft = sqft;
  const beds = _numOrNull(row.beds, _numOrNull(raw.beds));
  if (beds != null) out.beds = beds;
  const baths = _numOrNull(row.baths, _numOrNull(raw.baths));
  if (baths != null) out.baths = baths;
  const stories = _numOrNull(row.stories, _numOrNull(raw.stories));
  if (stories != null) out.stories = stories;
  const garageSpaces = _numOrNull(row.garage_spaces, _numOrNull(raw.garageSpaces));
  if (garageSpaces != null) out.garageSpaces = garageSpaces;
  const buildYear = _numOrNull(row.build_year, _numOrNull(raw.buildYear));
  if (buildYear != null) out.buildYear = buildYear;
  const lotSqFt = _numOrNull(row.lot_sqft, _numOrNull(raw.lotSqFt));
  if (lotSqFt != null) out.lotSqFt = lotSqFt;
  const lotAcres = _numOrNull(row.lot_acres, _numOrNull(raw.lotAcres));
  if (lotAcres != null) out.lotAcres = lotAcres;
  const propertyType = row.property_type ?? raw.propertyType ?? null;
  if (propertyType) out.propertyType = propertyType;
  const landValue = _numOrNull(row.land_value, _numOrNull(raw.landValue));
  if (landValue != null) out.landValue = landValue;
  const buildingValue = _numOrNull(row.building_value, _numOrNull(raw.buildingValue));
  if (buildingValue != null) out.buildingValue = buildingValue;
  const annualTax = _numOrNull(row.annual_tax, _numOrNull(raw.annualTax));
  if (annualTax != null) out.annualTax = annualTax;
  const taxDelinquentYear = row.tax_delinquent_year ?? raw.taxDelinquentYear ?? null;
  if (taxDelinquentYear) out.taxDelinquentYear = String(taxDelinquentYear);
  const salePrice = _numOrNull(row.sale_price, _numOrNull(raw.salePrice));
  if (salePrice != null) out.salePrice = salePrice;
  const saleDate = row.sale_date ?? raw.saleDate ?? null;
  if (saleDate) out.saleDate = String(saleDate);
  const saleDeedType = row.sale_deed_type ?? raw.saleDeedType ?? null;
  if (saleDeedType) out.saleDeedType = saleDeedType;
  const yearsOwned = _numOrNull(row.years_owned, _numOrNull(raw.yearsOwned));
  if (yearsOwned != null) out.yearsOwned = yearsOwned;
  const homesteadStatus = row.homestead_status ?? raw.homesteadStatus ?? null;
  if (homesteadStatus) out.homesteadStatus = homesteadStatus;
  if (typeof row.owner_occupied === 'boolean') out.ownerOccupied = row.owner_occupied;
  else if (typeof raw.ownerOccupied === 'boolean') out.ownerOccupied = raw.ownerOccupied;
  const subdivision = row.subdivision ?? raw.subdivision ?? null;
  if (subdivision) out.subdivision = subdivision;
  const schoolDistrict = row.school_district ?? raw.schoolDistrict ?? null;
  if (schoolDistrict) out.schoolDistrict = String(schoolDistrict);
  const estimatedEquity = _numOrNull(row.estimated_equity, _numOrNull(raw.estimatedEquity));
  if (estimatedEquity != null) out.estimatedEquity = estimatedEquity;
  const equityPercent = _numOrNull(row.equity_percent, _numOrNull(raw.equityPercent));
  if (equityPercent != null) out.equityPercent = equityPercent;
  const openMortgageBalance = _numOrNull(row.open_mortgage_balance, _numOrNull(raw.openMortgageBalance));
  if (openMortgageBalance != null) out.openMortgageBalance = openMortgageBalance;
  const avmValue = _numOrNull(row.avm_value, _numOrNull(raw.avmValue));
  if (avmValue != null) out.avmValue = avmValue;
  const propertyDetailsSource = row.property_details_source ?? raw.propertyDetailsSource ?? null;
  if (propertyDetailsSource) out.propertyDetailsSource = propertyDetailsSource;
  const propertyDetailsEnrichedAt = _isoOrNull(row.property_details_enriched_at, raw.propertyDetailsEnrichedAt || null);
  if (propertyDetailsEnrichedAt) out.propertyDetailsEnrichedAt = propertyDetailsEnrichedAt;

  return out;
}

function _rowToAssignment(row) {
  if (!row) return null;
  const extra = (row.extra && typeof row.extra === 'object') ? row.extra : {};
  return {
    ...extra,
    assignmentId:    row.id,
    masterLeadId:    row.master_lead_id || null,
    ownerUid:        row.owner_uid,
    ownershipStatus: row.ownership_status || 'active',
    assignedBy:      row.assigned_by || extra.assignedBy || 'RoutingOrchestrator_v1',
    status:          row.status || 'New',
    advisorStatus:   row.advisor_status || null,
    outcome:         row.outcome || null,
    replyType:       row.reply_type || null,
    replyOutcome:    row.reply_outcome || null,
    notes:           row.notes ?? extra.notes ?? null,
    priorityScore:   row.priority_score != null ? Number(row.priority_score) : null,
    slaDeadline:     _isoOrNull(row.sla_deadline),
    assignedAt:      _isoOrNull(row.assigned_at),
    updatedAt:       _isoOrNull(row.updated_at),
  };
}

function _rowToAdvisorPool(r) {
  if (!r) return null;
  return {
    uid:                  r.uid,
    email:                r.email,
    app:                  r.app || 'click_contacts',
    vertical:             r.vertical || 'real_estate',
    firmName:             r.firm_name || '',
    geography:            r.geography || '',
    nicheIds:             r.niche_ids || [],
    topNiche:             r.top_niche || '',
    nicheScore:           r.niche_score != null ? Number(r.niche_score) : 0,
    nicheDiscoveredAt:    _isoOrNull(r.niche_discovered_at),
    nicheSource:          r.niche_source || '',
    licensedStates:       r.licensed_states || [],
    serviceStates:        (Array.isArray(r.service_states) && r.service_states.length)
      ? r.service_states
      : computeServiceStates(r.licensed_states),
    targetAUMBands:       r.target_aum_bands || [],
    plan:                 r.plan || 'solo',
    routingTier:          r.routing_tier || 'standard',
    activeLeadCap:        r.active_lead_cap ?? 25,
    activeLeadCount:      r.active_lead_count ?? 0,
    calendarCapacity:     r.calendar_capacity ?? 8,
    capPolicy:            r.cap_policy || 'hard',
    eligibleForRouting:   Boolean(r.eligible_for_routing),
    stripeSessionId:      r.stripe_session_id || null,
    stripeCustomerId:     r.stripe_customer_id || null,
    stripeSubscriptionId: r.stripe_subscription_id || null,
    subscriptionStatus:   r.subscription_status || null,
    cancelAtPeriodEnd:    Boolean(r.cancel_at_period_end),
    currentPeriodEnd:     _isoOrNull(r.current_period_end),
    billingUpdatedAt:     _isoOrNull(r.billing_updated_at),
    updatedAt:            _isoOrNull(r.updated_at),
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

  async function _loadSeatProfileSafe(uid) {
    if (!uid) return null;
    try {
      const res = await pgPool.query('SELECT * FROM advisor_pool WHERE uid = $1 LIMIT 1', [uid]);
      const row = res?.rows?.[0];
      if (!row) return null;
      return {
        firmName: row.firm_name || row.firmName || '',
        displayName: row.name || row.display_name || row.displayName || '',
        serviceStates: Array.isArray(row.service_states) ? row.service_states : (Array.isArray(row.serviceStates) ? row.serviceStates : []),
        licensedStates: Array.isArray(row.licensed_states) ? row.licensed_states : (Array.isArray(row.licensedStates) ? row.licensedStates : []),
        activeLeadCap: Number(row.active_lead_cap ?? row.activeLeadCap) || 25,
      };
    } catch (_) {
      return null;
    }
  }

  async function getLeadsForCaller({ callerUid, callerEmail, ids, advisorMode, vertical }) {
    const isOperator = isOperatorEmail(callerEmail);
    const requestedVertical = typeof vertical === 'string' ? vertical.trim().toLowerCase() : '';

    if (advisorMode || !Array.isArray(ids) || ids.length === 0) {
      const [assignRes, seatProfile] = await Promise.all([
        pgPool.query(
          `SELECT la.*, ml.id AS ml_exists,
                  ml.first_name, ml.last_name, ml.full_name, ml.email, ml.phone,
                  ml.title, ml.company, ml.city, ml.state, ml.zip,
                  ml.property_address, ml.property_pid, ml.co_owner, ml.home_value,
                  ml.estimated_aum, ml.lat, ml.lng, ml.coords_approximate,
                  ml.vertical, ml.verticals, ml.niche_id, ml.re_niche_id, ml.deal_side,
                  ml.status AS ml_status, ml.enrichment_status, ml.enrichment_sources,
                  ml.ownership_status AS ml_ownership_status, ml.current_owner_uid,
                  ml.fit_score, ml.timing_score, ml.priority_score AS ml_priority_score,
                  ml.sqft, ml.beds, ml.baths, ml.stories, ml.garage_spaces, ml.build_year,
                  ml.lot_sqft, ml.lot_acres, ml.property_type, ml.land_value, ml.building_value,
                  ml.annual_tax, ml.tax_delinquent_year, ml.sale_price, ml.sale_date,
                  ml.sale_deed_type, ml.years_owned, ml.homestead_status, ml.owner_occupied,
                  ml.subdivision, ml.school_district, ml.estimated_equity, ml.equity_percent,
                  ml.open_mortgage_balance, ml.avm_value, ml.property_details_source,
                  ml.property_details_enriched_at,
                  ml.signals, ml.reason_codes, ml.raw_payload, ml.source, ml.updated_at AS ml_updated_at
           FROM lead_assignments la
           LEFT JOIN master_leads ml ON ml.id = la.master_lead_id
           WHERE la.owner_uid = $1
             AND la.ownership_status IN ('active', 'pending')
           ORDER BY la.assigned_at DESC
           LIMIT 1000`,
          [callerUid]
        ),
        _loadSeatProfileSafe(callerUid),
      ]);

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
          seatProfile,
        };
      }

      if (!assignRows.length) {
        return { leads: [], assignments: [], advisorMode: true, count: 0, seatProfile };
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
        seatProfile,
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
      `LOWER(COALESCE(ml.subdivision, '')) LIKE $1 ESCAPE '\\'`,
      `LOWER(COALESCE(ml.school_district, '')) LIKE $1 ESCAPE '\\'`,
      `LOWER(COALESCE(ml.property_type, '')) LIKE $1 ESCAPE '\\'`,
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
        if (col === 'signals') {
          params.push(JSON.stringify(val));
          setClauses.push(`${col} = $${params.length}::jsonb`);
        } else {
          params.push(val);
          setClauses.push(`${col} = $${params.length}`);
        }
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

  // ── Billing & Advisor Pool Parity ──────────────────────────────────────
  async function getAdvisorPoolDoc(uid) {
    if (!uid) return null;
    const res = await pgPool.query('SELECT * FROM advisor_pool WHERE uid = $1 LIMIT 1', [uid]);
    return res.rows?.[0] ? _rowToAdvisorPool(res.rows[0]) : null;
  }

  async function setAdvisorStripeCustomerId(uid, customerId) {
    if (!uid || !customerId) return;
    await pgPool.query(
      `UPDATE advisor_pool SET stripe_customer_id = $2, updated_at = $3 WHERE uid = $1`,
      [uid, customerId, new Date().toISOString()]
    );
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

    const activeRes = await pgPool.query(
      `UPDATE advisor_pool
       SET plan = $2,
           active_lead_cap = $3,
           stripe_session_id = COALESCE($4, stripe_session_id),
           stripe_customer_id = COALESCE($5, stripe_customer_id),
           stripe_subscription_id = COALESCE($6, stripe_subscription_id),
           subscription_status = $7,
           billing_updated_at = $8,
           updated_at = $8
       WHERE LOWER(email) = $1`,
      [cleanEmail, plan, activeLeadCap, stripeSessionId || null, stripeCustomerId || null, stripeSubscriptionId || null, subscriptionStatus, now]
    );

    const emailKey = cleanEmail.replace('@', '_at_');
    const p = pendingRecord || {};
    await pgPool.query(
      `INSERT INTO advisor_pool_pending (
         email_key, email, status, stripe_session_id, stripe_customer_id, stripe_subscription_id,
         subscription_status, plan, amount_paid_cents, source, app, vertical, cohort,
         niche_ids, licensed_states, service_states, active_lead_cap, calendar_capacity,
         eligible_for_routing, routing_tier, firm_name, geography, billing_updated_at, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10, $11, $12, $13,
         $14, $15, $16, $17, $18,
         $19, $20, $21, $22, $23, $23, $23
       )
       ON CONFLICT (email_key) DO UPDATE SET
         stripe_session_id = COALESCE(EXCLUDED.stripe_session_id, advisor_pool_pending.stripe_session_id),
         stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, advisor_pool_pending.stripe_customer_id),
         stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, advisor_pool_pending.stripe_subscription_id),
         subscription_status = EXCLUDED.subscription_status,
         plan = EXCLUDED.plan,
         active_lead_cap = EXCLUDED.active_lead_cap,
         billing_updated_at = EXCLUDED.billing_updated_at,
         updated_at = EXCLUDED.updated_at`,
      [
        emailKey,
        cleanEmail,
        p.status || 'pending_gmail',
        stripeSessionId || null,
        stripeCustomerId || null,
        stripeSubscriptionId || null,
        subscriptionStatus || 'paid',
        plan || 'solo',
        Number(p.amountPaidCents || 0),
        p.source || 'stripe_checkout',
        p.app || 'click_contacts',
        p.vertical || 'real_estate',
        p.cohort || 'Cohort-2-2026',
        Array.isArray(p.nicheIds) ? p.nicheIds : [],
        Array.isArray(p.licensedStates) ? p.licensedStates : [],
        Array.isArray(p.serviceStates) && p.serviceStates.length ? p.serviceStates : ['ALL'],
        Number(activeLeadCap || 25),
        Number(p.calendarCapacity || (plan === 'team' ? 20 : 8)),
        Boolean(p.eligibleForRouting),
        p.routingTier || (plan === 'team' ? 'team' : 'standard'),
        p.firmName || '',
        p.geography || '',
        now,
      ]
    );

    return { activeUpdated: activeRes.rowCount || 0, pendingUpserted: true };
  }

  async function updateBillingByStripeIds({ customerId, subscriptionId }, patch = {}) {
    if (!customerId && !subscriptionId) return 0;
    const now = new Date().toISOString();
    const sets = ['billing_updated_at = $1', 'updated_at = $1'];
    const params = [now];

    if (patch.subscriptionStatus !== undefined) {
      params.push(patch.subscriptionStatus);
      sets.push(`subscription_status = $${params.length}`);
    }
    if (patch.cancelAtPeriodEnd !== undefined) {
      params.push(Boolean(patch.cancelAtPeriodEnd));
      sets.push(`cancel_at_period_end = $${params.length}`);
    }
    if (patch.currentPeriodEnd !== undefined) {
      params.push(patch.currentPeriodEnd);
      sets.push(`current_period_end = $${params.length}`);
    }
    if (patch.eligibleForRouting !== undefined) {
      params.push(Boolean(patch.eligibleForRouting));
      sets.push(`eligible_for_routing = $${params.length}`);
    }

    const whereClauses = [];
    if (customerId) {
      params.push(customerId);
      whereClauses.push(`stripe_customer_id = $${params.length}`);
    }
    if (subscriptionId) {
      params.push(subscriptionId);
      whereClauses.push(`stripe_subscription_id = $${params.length}`);
    }
    const whereSql = whereClauses.join(' OR ');

    const r1 = await pgPool.query(`UPDATE advisor_pool SET ${sets.join(', ')} WHERE ${whereSql}`, params);
    const r2 = await pgPool.query(`UPDATE advisor_pool_pending SET ${sets.join(', ')} WHERE ${whereSql}`, params);
    return (r1.rowCount || 0) + (r2.rowCount || 0);
  }

  // ── Assignments CRUD Parity ────────────────────────────────────────────
  async function listAssignments({ callerUid, limit = 500 }) {
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 500));
    const res = await pgPool.query(
      `SELECT * FROM lead_assignments
       WHERE owner_uid = $1 AND ownership_status IN ('active', 'pending')
       ORDER BY assigned_at DESC
       LIMIT $2`,
      [callerUid, safeLimit]
    );
    return (res.rows || []).map(_rowToAssignment);
  }

  async function createAssignment({ callerUid, callerEmail, data = {} }) {
    const isOperator = isOperatorEmail(callerEmail);
    if (!isOperator && data.masterLeadId) {
      const err = new Error('Direct masterLeadId assignment is forbidden; use routed leads.');
      err.code = 'permission-denied';
      throw err;
    }
    const id = `asgn_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    const extra = { ...data };
    delete extra.ownerUid;
    delete extra.ownershipStatus;
    delete extra.assignedBy;
    delete extra.masterLeadId;

    await pgPool.query(
      `INSERT INTO lead_assignments (
         id, master_lead_id, owner_uid, ownership_status, assigned_by,
         status, advisor_status, notes, priority_score, extra, assigned_at, updated_at
       ) VALUES ($1, $2, $3, 'active', 'saveAlAssignment_v2', $4, $5, $6, $7, $8::jsonb, $9, $9)`,
      [
        id,
        isOperator && data.masterLeadId ? String(data.masterLeadId) : null,
        callerUid,
        String(data.status || 'new'),
        data.advisorStatus ? String(data.advisorStatus) : null,
        data.notes ? String(data.notes) : null,
        _numOrNull(data.priorityScore),
        JSON.stringify(extra),
        now,
      ]
    );

    return {
      assignmentId: id,
      masterLeadId: isOperator && data.masterLeadId ? String(data.masterLeadId) : null,
      ownerUid: callerUid,
      ownershipStatus: 'active',
      assignedBy: 'saveAlAssignment_v2',
      status: String(data.status || 'new'),
      assignedAt: now,
      updatedAt: now,
      ...extra,
    };
  }

  async function updateAssignment({ callerUid, callerEmail, assignmentId, patch = {} }) {
    if (!assignmentId || typeof assignmentId !== 'string') {
      const err = new Error('assignmentId is required.');
      err.code = 'invalid-argument';
      throw err;
    }
    const existingRes = await pgPool.query('SELECT * FROM lead_assignments WHERE id = $1 LIMIT 1', [assignmentId]);
    const existing = existingRes.rows?.[0];
    if (!existing) {
      const err = new Error('Assignment not found.');
      err.code = 'not-found';
      throw err;
    }
    if (!isOperatorEmail(callerEmail) && existing.owner_uid !== callerUid) {
      const err = new Error('Not authorized to modify this assignment.');
      err.code = 'permission-denied';
      throw err;
    }

    const setClauses = [];
    const params = [];
    for (const [key, col] of Object.entries(ALLOWED_ASSIGNMENT_UPDATE_FIELDS)) {
      if (patch[key] !== undefined) {
        params.push(patch[key]);
        setClauses.push(`${col} = $${params.length}`);
      }
    }
    if (!setClauses.length) {
      return _rowToAssignment(existing);
    }

    const now = new Date().toISOString();
    params.push(now);
    setClauses.push(`updated_at = $${params.length}`);
    params.push(assignmentId);

    const updatedRes = await pgPool.query(
      `UPDATE lead_assignments SET ${setClauses.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params
    );
    return _rowToAssignment(updatedRes.rows?.[0] || { ...existing, updated_at: now });
  }

  // ── Workspace, Settings & Outreach Outcomes Parity ─────────────────────
  async function getAdvisorSettings({ callerUid }) {
    const res = await pgPool.query('SELECT * FROM advisor_settings WHERE uid = $1 LIMIT 1', [callerUid]);
    const row = res.rows?.[0];
    if (!row) return { bookingLink: null, activeVertical: null };
    return {
      bookingLink: row.booking_link || null,
      activeVertical: row.active_vertical || null,
      bookingLinkUpdatedAt: _isoOrNull(row.booking_link_updated_at),
      verticalUpdatedAt: _isoOrNull(row.vertical_updated_at),
      updatedAt: _isoOrNull(row.updated_at),
    };
  }

  async function saveAdvisorSettings({ callerUid, data = {} }) {
    const now = new Date().toISOString();
    const bookingLink = typeof data.bookingLink === 'string' ? data.bookingLink.trim() : null;
    const activeVertical = typeof data.activeVertical === 'string' ? data.activeVertical.trim() : null;
    await pgPool.query(
      `INSERT INTO advisor_settings (uid, booking_link, active_vertical, booking_link_updated_at, vertical_updated_at, updated_at)
       VALUES ($1, $2, COALESCE($3, 'real_estate'), CASE WHEN $2 IS NOT NULL THEN $4 ELSE NULL END, CASE WHEN $3 IS NOT NULL THEN $4 ELSE NULL END, $4)
       ON CONFLICT (uid) DO UPDATE SET
         booking_link = COALESCE($2, advisor_settings.booking_link),
         active_vertical = COALESCE($3, advisor_settings.active_vertical),
         booking_link_updated_at = CASE WHEN $2 IS NOT NULL THEN $4 ELSE advisor_settings.booking_link_updated_at END,
         vertical_updated_at = CASE WHEN $3 IS NOT NULL THEN $4 ELSE advisor_settings.vertical_updated_at END,
         updated_at = $4`,
      [callerUid, bookingLink, activeVertical, now]
    );
    return getAdvisorSettings({ callerUid });
  }

  async function getWorkspace({ callerUid }) {
    const [docsRes, caRes, settings, advisorPool] = await Promise.all([
      pgPool.query('SELECT doc_name, data, updated_at FROM user_workspace_docs WHERE uid = $1', [callerUid]),
      pgPool.query('SELECT handoffs, updated_at FROM click_analytics WHERE uid = $1 LIMIT 1', [callerUid]),
      getAdvisorSettings({ callerUid }),
      getAdvisorPoolDoc(callerUid),
    ]);

    const docs = {
      nicheProfile: null,
      nicheAnswers: {},
      icpConfig: null,
      advisorProfile: null,
      notes: null,
      weeklyCommitments: null,
      clickAnalytics: null,
    };
    for (const row of (docsRes.rows || [])) {
      if (ALLOWED_WORKSPACE_DOCS.has(row.doc_name)) {
        docs[row.doc_name] = row.data;
      }
    }
    if (caRes.rows?.[0]) {
      docs.clickAnalytics = {
        ...(docs.clickAnalytics && typeof docs.clickAnalytics === 'object' ? docs.clickAnalytics : {}),
        handoffs: caRes.rows[0].handoffs || [],
        updatedAt: _isoOrNull(caRes.rows[0].updated_at),
      };
    }

    return { advisorPool, settings, docs };
  }

  async function saveWorkspaceDoc({ callerUid, docName, data = {} }) {
    if (!ALLOWED_WORKSPACE_DOCS.has(docName)) {
      const err = new Error(`Unsupported workspace document: ${docName}`);
      err.code = 'invalid-argument';
      throw err;
    }
    const now = new Date().toISOString();
    const payload = { ...(data && typeof data === 'object' ? data : {}), updatedAt: now };

    await pgPool.query(
      `INSERT INTO user_workspace_docs (uid, doc_name, data, updated_at)
       VALUES ($1, $2, $3::jsonb, $4)
       ON CONFLICT (uid, doc_name) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
      [callerUid, docName, JSON.stringify(payload), now]
    );

    if (docName === 'clickAnalytics' && Array.isArray(data?.handoffs)) {
      await pgPool.query(
        `INSERT INTO click_analytics (uid, handoffs, updated_at)
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (uid) DO UPDATE SET handoffs = EXCLUDED.handoffs, updated_at = EXCLUDED.updated_at`,
        [callerUid, JSON.stringify(data.handoffs), now]
      );
    }

    // Safely mirror non-billing routing preferences to advisor_pool (never mutates caps/plan/billing)
    if (docName === 'advisorProfile' && Array.isArray(data?.licensedStates)) {
      const serviceStates = computeServiceStates(data.licensedStates);
      const calCap = Number.isFinite(Number(data.calendarCapacity)) ? Number(data.calendarCapacity) : null;
      await pgPool.query(
        `UPDATE advisor_pool
         SET licensed_states = $2,
             service_states = $3,
             firm_name = COALESCE(NULLIF($4, ''), firm_name),
             calendar_capacity = COALESCE($5, calendar_capacity),
             updated_at = $6
         WHERE uid = $1`,
        [callerUid, data.licensedStates, serviceStates, data.firmName || '', calCap, now]
      );
    }

    return { ok: true, docName, updatedAt: now };
  }

  async function listOutreachOutcomes({ callerUid, limit = 100 }) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    const res = await pgPool.query(
      `SELECT * FROM outreach_outcomes WHERE advisor_uid = $1 ORDER BY created_at DESC LIMIT $2`,
      [callerUid, safeLimit]
    );
    return (res.rows || []).map(r => ({
      id: r.id,
      advisorUid: r.advisor_uid,
      prospectId: r.prospect_id,
      nicheId: r.niche_id,
      channel: r.channel,
      stage: r.stage,
      angle: r.angle,
      variantChosen: r.variant_chosen,
      editedBeforeSend: Boolean(r.edited_before_send),
      sent: Boolean(r.sent),
      outcome: r.outcome,
      replyType: r.reply_type,
      replyClassification: r.reply_classification,
      timestamp: _isoOrNull(r.ts),
      createdAt: _isoOrNull(r.created_at),
    }));
  }

  async function createOutreachOutcome({ callerUid, data = {} }) {
    const id = `out_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    const ts = data.timestamp || now;
    await pgPool.query(
      `INSERT INTO outreach_outcomes (
         id, advisor_uid, prospect_id, niche_id, channel, stage, angle,
         variant_chosen, edited_before_send, sent, outcome, ts, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        id,
        callerUid,
        data.prospectId || null,
        data.nicheId || null,
        data.channel || null,
        data.stage || null,
        data.angle || null,
        data.variantChosen || null,
        Boolean(data.editedBeforeSend),
        Boolean(data.sent),
        data.outcome || null,
        ts,
        now,
      ]
    );
    return {
      id,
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
      timestamp: ts,
      createdAt: now,
    };
  }

  async function loadRoutingPoolForStates(leadStates = []) {
    const terms = [...new Set([...(leadStates || []).map(s => String(s || '').trim().toUpperCase()).filter(Boolean), 'ALL'])];
    const res = await pgPool.query(
      `SELECT uid, email, app, vertical, firm_name, geography, niche_ids, top_niche,
              niche_score, niche_discovered_at, niche_source, licensed_states,
              service_states, target_aum_bands, plan, routing_tier, active_lead_cap,
              active_lead_count, calendar_capacity, cap_policy, eligible_for_routing,
              stripe_session_id, stripe_customer_id, stripe_subscription_id,
              subscription_status, cancel_at_period_end, current_period_end, billing_updated_at, updated_at
       FROM advisor_pool
       WHERE eligible_for_routing = TRUE
         AND (service_states && $1::text[] OR COALESCE(array_length(service_states, 1), 0) = 0)`,
      [terms]
    );
    return (res.rows || []).map(r => ({
      uid: r.uid,
      data: _rowToAdvisorPool(r),
    }));
  }

  // ── Rate Limiting & TCPA / DNC Suppression ─────────────────────────────
  async function consumeRateLimit({ uid, action, bucket, limit }) {
    const now = new Date().toISOString();
    const res = await pgPool.query(
      `INSERT INTO rate_limit_counters (uid, action, bucket, count, updated_at)
       VALUES ($1, $2, $3, 1, $5)
       ON CONFLICT (uid, action, bucket) DO UPDATE
         SET count = rate_limit_counters.count + 1,
             updated_at = $5
         WHERE rate_limit_counters.count < $4
       RETURNING count`,
      [uid, action, bucket, limit, now]
    );
    const row = res.rows?.[0];
    if (!row) {
      return { allowed: false, count: limit, limit, remaining: 0, bucket };
    }
    const cur = Number(row.count || 1);
    return {
      allowed: cur <= limit,
      count: cur,
      limit,
      remaining: Math.max(0, limit - cur),
      bucket,
    };
  }

  async function addSuppressionEntry({ callerUid, callerEmail, data = {} }) {
    const id = `sup_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    const cleanPhone = typeof data.phone === 'string' ? data.phone.replace(/\D/g, '').slice(0, 20) : '';
    const cleanEmail = typeof data.email === 'string' ? data.email.trim().toLowerCase().slice(0, 200) : '';
    const record = {
      id,
      ownerUid: callerUid,
      masterLeadId: typeof data.masterLeadId === 'string' && data.masterLeadId.trim() ? data.masterLeadId.trim() : null,
      prospectId: typeof data.prospectId === 'string' && data.prospectId.trim() ? data.prospectId.trim() : null,
      assignmentId: typeof data.assignmentId === 'string' && data.assignmentId.trim() ? data.assignmentId.trim() : null,
      phone: cleanPhone || null,
      email: cleanEmail || null,
      reason: String(data.reason || 'tcpa_opt_out').slice(0, 64),
      notes: typeof data.notes === 'string' ? data.notes.trim().slice(0, 500) : null,
      suppressedAt: now,
    };

    await pgPool.query(
      `INSERT INTO suppression_registry (
         id, owner_uid, master_lead_id, prospect_id, assignment_id,
         phone, email, reason, notes, suppressed_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        record.id, record.ownerUid, record.masterLeadId, record.prospectId, record.assignmentId,
        record.phone, record.email, record.reason, record.notes, record.suppressedAt,
      ]
    );

    if (record.assignmentId) {
      await pgPool.query(
        `UPDATE lead_assignments
         SET status = 'Do Not Contact',
             advisor_status = 'Do Not Contact',
             outcome = 'do_not_contact',
             extra = COALESCE(extra, '{}'::jsonb) || '{"doNotContact":true}'::jsonb,
             updated_at = $3
         WHERE id = $1 AND ($4::boolean OR owner_uid = $2)`,
        [record.assignmentId, callerUid, now, isOperatorEmail(callerEmail)]
      ).catch(() => {});
    }
    return record;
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

    const params = [isOperator, ownerUid];
    const matchClauses = [];
    if (cleanId) {
      params.push(cleanId);
      matchClauses.push(`id = $${params.length}`);
    }
    if (cleanProspectId) {
      params.push(cleanProspectId);
      matchClauses.push(`(prospect_id = $${params.length} OR master_lead_id = $${params.length})`);
    }
    if (cleanMasterLeadId) {
      params.push(cleanMasterLeadId);
      matchClauses.push(`(master_lead_id = $${params.length} OR prospect_id = $${params.length})`);
    }
    if (cleanAssignmentId) {
      params.push(cleanAssignmentId);
      matchClauses.push(`assignment_id = $${params.length}`);
    }
    if (cleanPhone) {
      params.push(cleanPhone);
      matchClauses.push(`REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g') = $${params.length}`);
    }
    if (cleanEmail) {
      params.push(cleanEmail);
      matchClauses.push(`LOWER(COALESCE(email, '')) = $${params.length}`);
    }

    if (!matchClauses.length) {
      return { ok: true, removedCount: 0, removedIds: [], assignmentUpdated: false, masterLeadUpdated: false };
    }

    const delRes = await pgPool.query(
      `DELETE FROM suppression_registry
       WHERE ($1::boolean OR owner_uid = $2)
         AND (${matchClauses.join(' OR ')})
       RETURNING id, assignment_id, master_lead_id`,
      params
    );

    const deletedRows = delRes.rows || [];
    const removedIds = deletedRows.map(r => r.id).filter(Boolean);
    const assignmentIdsToReset = new Set(cleanAssignmentId ? [cleanAssignmentId] : []);
    const masterLeadIdsToClear = new Set(cleanMasterLeadId ? [cleanMasterLeadId] : []);

    for (const r of deletedRows) {
      if (r.assignment_id) assignmentIdsToReset.add(r.assignment_id);
      if (r.master_lead_id) masterLeadIdsToClear.add(r.master_lead_id);
    }

    let assignmentUpdated = false;
    for (const aId of assignmentIdsToReset) {
      const updRes = await pgPool.query(
        `UPDATE lead_assignments
         SET status = 'New',
             advisor_status = 'New',
             outcome = NULL,
             extra = COALESCE(extra, '{}'::jsonb) || '{"doNotContact":false}'::jsonb,
             updated_at = $3
         WHERE id = $1 AND ($4::boolean OR owner_uid = $2)
         RETURNING id, master_lead_id`,
        [aId, ownerUid, now, isOperator]
      ).catch(() => ({ rows: [], rowCount: 0 }));
      if ((updRes.rowCount || (updRes.rows || []).length) > 0) {
        assignmentUpdated = true;
        if (updRes.rows?.[0]?.master_lead_id) {
          masterLeadIdsToClear.add(updRes.rows[0].master_lead_id);
        }
      }
    }

    let masterLeadUpdated = false;
    for (const mlId of masterLeadIdsToClear) {
      let canClearMaster = isOperator;
      if (!canClearMaster && ownerUid) {
        const ownRes = await pgPool.query(
          `SELECT 1 FROM lead_assignments WHERE owner_uid = $1 AND master_lead_id = $2 LIMIT 1`,
          [ownerUid, mlId]
        ).catch(() => ({ rows: [] }));
        canClearMaster = Boolean((ownRes.rows || []).length > 0);
      }
      if (canClearMaster) {
        const mlRes = await pgPool.query(
          `UPDATE master_leads
           SET raw_payload = COALESCE(raw_payload, '{}'::jsonb) || '{"doNotContact":false,"suppressed":false,"suppressionReason":null}'::jsonb,
               updated_at = $2
           WHERE id = $1`,
          [mlId, now]
        ).catch(() => ({ rowCount: 0 }));
        if ((mlRes.rowCount || 0) > 0) masterLeadUpdated = true;
      }
    }

    await logAudit('suppression_cleared', {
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
    const res = await pgPool.query(
      `SELECT * FROM suppression_registry WHERE owner_uid = $1 ORDER BY suppressed_at DESC LIMIT $2`,
      [callerUid, safeLimit]
    );
    return (res.rows || []).map(r => ({
      id: r.id,
      ownerUid: r.owner_uid,
      masterLeadId: r.master_lead_id,
      prospectId: r.prospect_id,
      assignmentId: r.assignment_id,
      phone: r.phone,
      email: r.email,
      reason: r.reason,
      notes: r.notes,
      suppressedAt: _isoOrNull(r.suppressed_at),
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
    loadRoutingPoolForStates,
  };
}

module.exports = {
  PROPERTY_SPEC_COLUMN_MAP,
  MASTER_LEAD_PATCH_COLUMN_MAP,
  ALLOWED_WORKSPACE_DOCS,
  ALLOWED_ASSIGNMENT_UPDATE_FIELDS,
  _escapeLikePattern,
  _rowToMasterLead,
  _rowToAssignment,
  _rowToAdvisorPool,
  createPostgresRepository,
};
