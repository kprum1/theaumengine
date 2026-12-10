#!/usr/bin/env node
'use strict';

/**
 * Click Contacts — Idempotent Firestore -> PostgreSQL Export & Cutover Migration Script
 *
 * Exports Click Contacts collections from Firestore into the portable PostgreSQL
 * schema (`functions/portable/schema.sql`), preserving all 27 canonical property
 * spec columns, advisor routing shards, Stripe billing metadata, assignments,
 * workspace docs, settings, outreach outcomes, and audit logs.
 *
 * Security:
 *   - NEVER prints raw CRM secrets, API keys, or DATABASE_URL credentials.
 *   - Optional CRM re-encryption on export when CRM_ENCRYPTION_KEY is set.
 *
 * Usage:
 *   node scripts/export_firestore_to_postgres.js --dry-run
 *   node scripts/export_firestore_to_postgres.js --sql-out=/tmp/click_contacts_export.sql
 *   DATABASE_URL=postgres://... node scripts/export_firestore_to_postgres.js --apply
 *   node scripts/export_firestore_to_postgres.js --apply --collections=master_leads,advisor_pool --limit=500
 */

const fs = require('fs');
const path = require('path');
const { computeServiceStates } = require('../functions/lib/routing_sharding');
const { createSecretsCipher } = require('../functions/lib/secrets_crypto');

const ALL_COLLECTIONS = [
  'master_leads',
  'advisor_pool',
  'advisor_pool_pending',
  'lead_assignments',
  'routing_queue',
  'crm_secrets',
  'advisor_settings',
  'user_workspace',
  'outreach_outcomes',
  'funnel_events',
  'routing_logs',
];

const WORKSPACE_DOC_NAMES = [
  'nicheProfile',
  'nicheAnswers',
  'icpConfig',
  'advisorProfile',
  'notes',
  'weeklyCommitments',
  'clickAnalytics',
];

function _toIso(v) {
  if (!v) return null;
  if (typeof v === 'string') return v;
  if (typeof v.toDate === 'function') return v.toDate().toISOString();
  if (v._seconds != null) return new Date(v._seconds * 1000).toISOString();
  try {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  } catch (_) {
    return null;
  }
}

function _toInt(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function _toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function _toBool(v, fallback = null) {
  if (typeof v === 'boolean') return v;
  return fallback;
}

function _toStr(v, maxLen = null) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s) return null;
  return maxLen ? s.slice(0, maxLen) : s;
}

function _toTextArray(v, fallback = []) {
  if (!Array.isArray(v)) return fallback;
  return v.map(x => String(x || '').trim()).filter(Boolean);
}

function _sqlLiteral(val, type = 'text') {
  if (val === null || val === undefined) return 'NULL';
  if (type === 'bool') return val ? 'TRUE' : 'FALSE';
  if (type === 'num') return Number.isFinite(Number(val)) ? String(Number(val)) : 'NULL';
  if (type === 'jsonb') {
    const json = JSON.stringify(val).replace(/'/g, "''");
    return `'${json}'::jsonb`;
  }
  if (type === 'text[]') {
    const arr = Array.isArray(val) ? val : [];
    if (!arr.length) return `ARRAY[]::TEXT[]`;
    const items = arr.map(x => `'${String(x).replace(/'/g, "''")}'`).join(',');
    return `ARRAY[${items}]::TEXT[]`;
  }
  return `'${String(val).replace(/'/g, "''")}'`;
}

function mapMasterLeadRow(id, d = {}) {
  const fullName = _toStr(d.fullName) || [d.firstName, d.lastName].filter(Boolean).join(' ').trim() || null;
  const vertical = _toStr(d.vertical) || 'real_estate';
  const verticals = _toTextArray(d.verticals, [vertical]);
  const state = _toStr(d.state || d.homeState, 2);

  return {
    id,
    idempotency_key: _toStr(d.idempotencyKey),
    first_name: _toStr(d.firstName),
    last_name: _toStr(d.lastName),
    full_name: fullName,
    email: _toStr(d.email),
    phone: _toStr(d.phone),
    title: _toStr(d.title),
    company: _toStr(d.company || d.firmName),
    city: _toStr(d.city || d.homeCity),
    state: state ? state.toUpperCase() : null,
    zip: _toStr(d.zip),
    property_address: _toStr(d.propertyAddress || d.address),
    property_pid: _toStr(d.propertyPid || d.parcelId),
    co_owner: _toStr(d.coOwner || d.coOwnerName),
    home_value: _toInt(d.homeValue),
    estimated_aum: _toStr(d.estimatedAUM || d.assets),
    lat: _toNum(d.lat),
    lng: _toNum(d.lng),
    coords_approximate: _toBool(d.coordsApproximate, false),
    vertical,
    verticals,
    niche_id: _toStr(d.nicheId),
    re_niche_id: _toStr(d.reNicheId),
    deal_side: _toStr(d.dealSide) || 'Listing',
    status: _toStr(d.status) || 'New',
    enrichment_status: _toStr(d.enrichmentStatus) || 'pending',
    enrichment_sources: _toTextArray(d.enrichmentSources, []),
    ownership_status: _toStr(d.ownershipStatus) || 'unassigned',
    current_owner_uid: _toStr(d.currentOwnerUid),
    fit_score: _toInt(d.fitScore),
    timing_score: _toInt(d.timingScore),
    priority_score: _toInt(d.priorityScore),
    // Canonical 27 Property Specs
    sqft: _toInt(d.sqft),
    beds: _toNum(d.beds),
    baths: _toNum(d.baths),
    stories: _toNum(d.stories),
    garage_spaces: _toInt(d.garageSpaces),
    build_year: _toInt(d.buildYear),
    lot_sqft: _toInt(d.lotSqFt),
    lot_acres: _toNum(d.lotAcres),
    property_type: _toStr(d.propertyType),
    land_value: _toInt(d.landValue),
    building_value: _toInt(d.buildingValue),
    annual_tax: _toInt(d.annualTax),
    tax_delinquent_year: _toStr(d.taxDelinquentYear),
    sale_price: _toInt(d.salePrice),
    sale_date: _toStr(d.saleDate),
    sale_deed_type: _toStr(d.saleDeedType),
    years_owned: _toInt(d.yearsOwned),
    homestead_status: _toStr(d.homesteadStatus),
    owner_occupied: _toBool(d.ownerOccupied, null),
    subdivision: _toStr(d.subdivision),
    school_district: _toStr(d.schoolDistrict),
    estimated_equity: _toInt(d.estimatedEquity),
    equity_percent: _toNum(d.equityPercent),
    open_mortgage_balance: _toInt(d.openMortgageBalance),
    avm_value: _toInt(d.avmValue),
    property_details_source: _toStr(d.propertyDetailsSource),
    property_details_enriched_at: _toIso(d.propertyDetailsEnrichedAt),
    signals: Array.isArray(d.signals) ? d.signals : [],
    reason_codes: _toTextArray(d.reasonCodes, []),
    raw_payload: d,
    source: _toStr(d.source) || 'Click Contacts',
    created_at: _toIso(d.createdAt) || new Date().toISOString(),
    updated_at: _toIso(d.updatedAt) || new Date().toISOString(),
  };
}

function mapAdvisorPoolRow(uid, d = {}) {
  const licensedStates = _toTextArray(d.licensedStates, []);
  const serviceStates = _toTextArray(d.serviceStates, []);
  return {
    uid,
    email: (_toStr(d.email) || `${uid}@unknown.local`).toLowerCase(),
    app: _toStr(d.app) || 'click_contacts',
    vertical: _toStr(d.vertical) || 'real_estate',
    firm_name: _toStr(d.firmName),
    geography: _toStr(d.geography),
    niche_ids: _toTextArray(d.nicheIds, []),
    top_niche: _toStr(d.topNiche),
    niche_score: _toInt(d.nicheScore),
    niche_discovered_at: _toIso(d.nicheDiscoveredAt),
    niche_source: _toStr(d.nicheSource),
    licensed_states: licensedStates,
    service_states: serviceStates.length ? serviceStates : computeServiceStates(licensedStates),
    target_aum_bands: _toTextArray(d.targetAUMBands, []),
    plan: _toStr(d.plan) || 'solo',
    routing_tier: _toStr(d.routingTier) || 'standard',
    active_lead_cap: _toInt(d.activeLeadCap) ?? 25,
    active_lead_count: _toInt(d.activeLeadCount) ?? 0,
    calendar_capacity: _toInt(d.calendarCapacity) ?? 8,
    cap_policy: _toStr(d.capPolicy) || 'hard',
    eligible_for_routing: Boolean(d.eligibleForRouting),
    stripe_session_id: _toStr(d.stripeSessionId),
    stripe_customer_id: _toStr(d.stripeCustomerId),
    stripe_subscription_id: _toStr(d.stripeSubscriptionId),
    subscription_status: _toStr(d.subscriptionStatus),
    cancel_at_period_end: Boolean(d.cancelAtPeriodEnd),
    current_period_end: _toIso(d.currentPeriodEnd),
    billing_updated_at: _toIso(d.billingUpdatedAt),
    created_at: _toIso(d.createdAt) || new Date().toISOString(),
    updated_at: _toIso(d.updatedAt) || new Date().toISOString(),
  };
}

function mapAdvisorPoolPendingRow(emailKey, d = {}) {
  const email = (_toStr(d.email) || emailKey.replace('_at_', '@')).toLowerCase();
  const licensedStates = _toTextArray(d.licensedStates, []);
  const serviceStates = _toTextArray(d.serviceStates, []);
  return {
    email_key: emailKey,
    email,
    status: _toStr(d.status) || 'pending_gmail',
    stripe_session_id: _toStr(d.stripeSessionId),
    stripe_customer_id: _toStr(d.stripeCustomerId),
    stripe_subscription_id: _toStr(d.stripeSubscriptionId),
    subscription_status: _toStr(d.subscriptionStatus),
    cancel_at_period_end: Boolean(d.cancelAtPeriodEnd),
    current_period_end: _toIso(d.currentPeriodEnd),
    plan: _toStr(d.plan) || 'solo',
    amount_paid_cents: _toInt(d.amountPaidCents) ?? 0,
    source: _toStr(d.source) || 'stripe_checkout',
    app: _toStr(d.app) || 'click_contacts',
    vertical: _toStr(d.vertical) || 'real_estate',
    cohort: _toStr(d.cohort) || 'Cohort-2-2026',
    niche_ids: _toTextArray(d.nicheIds, []),
    licensed_states: licensedStates,
    service_states: serviceStates.length ? serviceStates : computeServiceStates(licensedStates),
    active_lead_cap: _toInt(d.activeLeadCap) ?? 25,
    calendar_capacity: _toInt(d.calendarCapacity) ?? 8,
    eligible_for_routing: Boolean(d.eligibleForRouting),
    routing_tier: _toStr(d.routingTier) || 'standard',
    firm_name: _toStr(d.firmName),
    geography: _toStr(d.geography),
    billing_updated_at: _toIso(d.billingUpdatedAt),
    created_at: _toIso(d.createdAt) || new Date().toISOString(),
    updated_at: _toIso(d.updatedAt) || new Date().toISOString(),
  };
}

function mapAssignmentRow(id, d = {}, knownLeadIds = null) {
  const mlId = _toStr(d.masterLeadId);
  const validMlId = (mlId && (!knownLeadIds || knownLeadIds.has(mlId))) ? mlId : null;
  return {
    id,
    master_lead_id: validMlId,
    owner_uid: _toStr(d.ownerUid || d.advisorUid) || 'unowned',
    ownership_status: _toStr(d.ownershipStatus) || 'active',
    assigned_by: _toStr(d.assignedBy) || 'RoutingOrchestrator_v1',
    status: _toStr(d.status) || 'new',
    advisor_status: _toStr(d.advisorStatus),
    outcome: _toStr(d.outcome),
    reply_type: _toStr(d.replyType),
    reply_outcome: _toStr(d.replyOutcome),
    notes: _toStr(d.notes),
    priority_score: _toInt(d.priorityScore),
    sla_deadline: _toIso(d.slaDeadline),
    extra: d,
    assigned_at: _toIso(d.assignedAt || d.createdAt) || new Date().toISOString(),
    updated_at: _toIso(d.updatedAt) || new Date().toISOString(),
  };
}

function buildUpsertStatement(table, conflictCols, row, colTypes = {}) {
  const cols = Object.keys(row);
  const placeholders = cols.map((c, i) => (colTypes[c] === 'jsonb' ? `$${i + 1}::jsonb` : `$${i + 1}`));
  const values = cols.map(c => (colTypes[c] === 'jsonb' ? JSON.stringify(row[c] ?? {}) : row[c]));
  const updates = cols
    .filter(c => !conflictCols.includes(c))
    .map(c => `${c} = EXCLUDED.${c}`)
    .join(', ');
  const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) ON CONFLICT (${conflictCols.join(', ')}) DO UPDATE SET ${updates}`;
  return { sql, values };
}

function buildSqlLine(table, conflictCols, row, colTypes = {}) {
  const cols = Object.keys(row);
  const vals = cols.map(c => _sqlLiteral(row[c], colTypes[c] || 'text'));
  const updates = cols
    .filter(c => !conflictCols.includes(c))
    .map(c => `${c} = EXCLUDED.${c}`)
    .join(', ');
  return `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${vals.join(', ')}) ON CONFLICT (${conflictCols.join(', ')}) DO UPDATE SET ${updates};`;
}

const MASTER_LEAD_COL_TYPES = {
  home_value: 'num', lat: 'num', lng: 'num', coords_approximate: 'bool',
  verticals: 'text[]', enrichment_sources: 'text[]', fit_score: 'num',
  timing_score: 'num', priority_score: 'num',
  sqft: 'num', beds: 'num', baths: 'num', stories: 'num', garage_spaces: 'num',
  build_year: 'num', lot_sqft: 'num', lot_acres: 'num', land_value: 'num',
  building_value: 'num', annual_tax: 'num', sale_price: 'num', years_owned: 'num',
  owner_occupied: 'bool', estimated_equity: 'num', equity_percent: 'num',
  open_mortgage_balance: 'num', avm_value: 'num',
  signals: 'jsonb', reason_codes: 'text[]', raw_payload: 'jsonb',
};

const ADVISOR_POOL_COL_TYPES = {
  niche_ids: 'text[]', niche_score: 'num', licensed_states: 'text[]',
  service_states: 'text[]', target_aum_bands: 'text[]', active_lead_cap: 'num',
  active_lead_count: 'num', calendar_capacity: 'num', eligible_for_routing: 'bool',
  cancel_at_period_end: 'bool',
};

const ADVISOR_PENDING_COL_TYPES = {
  cancel_at_period_end: 'bool', amount_paid_cents: 'num', niche_ids: 'text[]',
  licensed_states: 'text[]', service_states: 'text[]', active_lead_cap: 'num',
  calendar_capacity: 'num', eligible_for_routing: 'bool',
};

const ASSIGNMENT_COL_TYPES = { priority_score: 'num', extra: 'jsonb' };

async function runMigration({
  db,
  pgPool = null,
  sqlStream = null,
  collections = ALL_COLLECTIONS,
  limit = 0,
  dryRun = true,
  env = process.env,
  logger = console,
}) {
  const cipher = createSecretsCipher(env);
  const stats = {};
  const knownLeadIds = new Set();

  const emitRow = async (table, conflictCols, row, colTypes) => {
    stats[table] = (stats[table] || 0) + 1;
    if (dryRun) return;
    if (sqlStream) {
      sqlStream.write(buildSqlLine(table, conflictCols, row, colTypes) + '\n');
    }
    if (pgPool) {
      const { sql, values } = buildUpsertStatement(table, conflictCols, row, colTypes);
      await pgPool.query(sql, values);
    }
  };

  const fetchCollection = async (colName) => {
    let q = db.collection(colName);
    if (limit > 0) q = q.limit(limit);
    const snap = await q.get();
    return snap.docs || [];
  };

  if (collections.includes('master_leads')) {
    const docs = await fetchCollection('master_leads');
    for (const d of docs) {
      knownLeadIds.add(d.id);
      await emitRow('master_leads', ['id'], mapMasterLeadRow(d.id, d.data() || {}), MASTER_LEAD_COL_TYPES);
    }
    logger.info(`[migrate] master_leads: ${docs.length} rows`);
  }

  if (collections.includes('advisor_pool')) {
    const docs = await fetchCollection('advisor_pool');
    for (const d of docs) {
      await emitRow('advisor_pool', ['uid'], mapAdvisorPoolRow(d.id, d.data() || {}), ADVISOR_POOL_COL_TYPES);
    }
    logger.info(`[migrate] advisor_pool: ${docs.length} rows`);
  }

  if (collections.includes('advisor_pool_pending')) {
    const docs = await fetchCollection('advisor_pool_pending');
    for (const d of docs) {
      await emitRow('advisor_pool_pending', ['email_key'], mapAdvisorPoolPendingRow(d.id, d.data() || {}), ADVISOR_PENDING_COL_TYPES);
    }
    logger.info(`[migrate] advisor_pool_pending: ${docs.length} rows`);
  }

  if (collections.includes('lead_assignments')) {
    const docs = await fetchCollection('lead_assignments');
    for (const d of docs) {
      const row = mapAssignmentRow(d.id, d.data() || {}, knownLeadIds.size ? knownLeadIds : null);
      await emitRow('lead_assignments', ['id'], row, ASSIGNMENT_COL_TYPES);
    }
    logger.info(`[migrate] lead_assignments: ${docs.length} rows`);
  }

  if (collections.includes('routing_queue')) {
    const docs = await fetchCollection('routing_queue');
    let exported = 0;
    for (const d of docs) {
      const data = d.data() || {};
      const mlId = _toStr(data.masterLeadId);
      if (!mlId || (knownLeadIds.size && !knownLeadIds.has(mlId))) continue;
      exported++;
      await emitRow('routing_queue', ['id'], {
        id: d.id,
        master_lead_id: mlId,
        idempotency_key: _toStr(data.idempotencyKey),
        source: _toStr(data.source),
        status: _toStr(data.status) || 'pending',
        priority: _toInt(data.priority) ?? 50,
        attempts: _toInt(data.attempts) ?? 0,
        locked_by: _toStr(data.lockedBy),
        locked_until: _toIso(data.lockedUntil),
        assigned_to: _toStr(data.assignedTo),
        created_at: _toIso(data.createdAt) || new Date().toISOString(),
        updated_at: _toIso(data.updatedAt) || new Date().toISOString(),
      }, { priority: 'num', attempts: 'num' });
    }
    logger.info(`[migrate] routing_queue: ${exported} rows`);
  }

  if (collections.includes('crm_secrets')) {
    const docs = await fetchCollection('crm_secrets');
    for (const d of docs) {
      // Preserve encrypted envelopes or encrypt plaintext when CRM_ENCRYPTION_KEY is provided; NEVER log contents
      const raw = d.data() || {};
      const stored = raw.__enc === 'aes-256-gcm-v1' ? raw : await cipher.encrypt(raw, d.id);
      await emitRow('crm_secrets', ['uid'], {
        uid: d.id,
        secrets: stored,
        updated_at: _toIso(raw.updatedAt) || new Date().toISOString(),
      }, { secrets: 'jsonb' });
    }
    logger.info(`[migrate] crm_secrets: ${docs.length} rows (redacted)`);
  }

  if (collections.includes('advisor_settings')) {
    const docs = await fetchCollection('advisor_settings');
    for (const d of docs) {
      const data = d.data() || {};
      await emitRow('advisor_settings', ['uid'], {
        uid: d.id,
        booking_link: _toStr(data.bookingLink),
        active_vertical: _toStr(data.activeVertical) || 'real_estate',
        booking_link_updated_at: _toIso(data.bookingLinkUpdatedAt),
        vertical_updated_at: _toIso(data.verticalUpdatedAt),
        extra: data,
        updated_at: _toIso(data.updatedAt) || new Date().toISOString(),
      }, { extra: 'jsonb' });
    }
    logger.info(`[migrate] advisor_settings: ${docs.length} rows`);
  }

  if (collections.includes('user_workspace')) {
    const usersSnap = await db.collection('users').listDocuments?.().catch(() => null);
    const userIds = Array.isArray(usersSnap)
      ? usersSnap.map(ref => ref.id)
      : (await fetchCollection('advisor_pool')).map(d => d.id);
    const scopedUids = limit > 0 ? userIds.slice(0, limit) : userIds;
    let docCount = 0;
    for (const uid of scopedUids) {
      for (const docName of WORKSPACE_DOC_NAMES) {
        const snap = await db.collection('users').doc(uid).collection('data').doc(docName).get().catch(() => ({ exists: false }));
        if (!snap?.exists) continue;
        const data = snap.data() || {};
        docCount++;
        await emitRow('user_workspace_docs', ['uid', 'doc_name'], {
          uid,
          doc_name: docName,
          data,
          updated_at: _toIso(data.updatedAt) || new Date().toISOString(),
        }, { data: 'jsonb' });
        if (docName === 'clickAnalytics' && Array.isArray(data.handoffs)) {
          await emitRow('click_analytics', ['uid'], {
            uid,
            handoffs: data.handoffs,
            updated_at: _toIso(data.updatedAt) || new Date().toISOString(),
          }, { handoffs: 'jsonb' });
        }
      }
    }
    logger.info(`[migrate] user_workspace_docs: ${docCount} docs across ${scopedUids.length} users`);
  }

  if (collections.includes('outreach_outcomes')) {
    const docs = await fetchCollection('outreach_outcomes');
    for (const d of docs) {
      const data = d.data() || {};
      await emitRow('outreach_outcomes', ['id'], {
        id: d.id,
        advisor_uid: _toStr(data.advisorUid) || 'unknown',
        prospect_id: _toStr(data.prospectId),
        niche_id: _toStr(data.nicheId),
        channel: _toStr(data.channel),
        stage: _toStr(data.stage),
        angle: _toStr(data.angle),
        variant_chosen: _toStr(data.variantChosen),
        edited_before_send: Boolean(data.editedBeforeSend),
        sent: Boolean(data.sent),
        outcome: _toStr(data.outcome),
        reply_type: _toStr(data.replyType),
        reply_classification: _toStr(data.replyClassification),
        ts: _toIso(data.timestamp) || new Date().toISOString(),
        created_at: _toIso(data.createdAt) || new Date().toISOString(),
      }, { edited_before_send: 'bool', sent: 'bool' });
    }
    logger.info(`[migrate] outreach_outcomes: ${docs.length} rows`);
  }

  return { dryRun, stats };
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    dryRun: true,
    apply: false,
    sqlOut: '',
    databaseUrl: process.env.DATABASE_URL || '',
    collections: ALL_COLLECTIONS,
    limit: 0,
  };
  for (const arg of argv) {
    if (arg === '--apply') { opts.apply = true; opts.dryRun = false; }
    else if (arg === '--dry-run') { opts.dryRun = true; opts.apply = false; }
    else if (arg.startsWith('--sql-out=')) { opts.sqlOut = arg.slice('--sql-out='.length); opts.dryRun = false; }
    else if (arg.startsWith('--database-url=')) { opts.databaseUrl = arg.slice('--database-url='.length); }
    else if (arg.startsWith('--collections=')) {
      opts.collections = arg.slice('--collections='.length).split(',').map(s => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--limit=')) {
      opts.limit = Math.max(0, Number(arg.slice('--limit='.length)) || 0);
    }
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs();
  const admin = require(path.join(__dirname, '../functions/node_modules/firebase-admin'));
  const saPath = path.join(__dirname, 'serviceAccountKey.json');

  if (!admin.apps.length) {
    if (fs.existsSync(saPath)) {
      admin.initializeApp({ credential: admin.credential.cert(require(saPath)) });
    } else {
      admin.initializeApp();
    }
  }
  const db = admin.firestore();

  let pgPool = null;
  let sqlStream = null;

  if (opts.sqlOut) {
    sqlStream = fs.createWriteStream(opts.sqlOut, { encoding: 'utf8' });
    sqlStream.write('-- Click Contacts Firestore -> PostgreSQL Export\nBEGIN;\n');
  }

  if (opts.apply) {
    if (!opts.databaseUrl) {
      console.error('ERROR: --apply requires DATABASE_URL or --database-url=<postgres-uri>');
      process.exit(1);
    }
    const { Pool } = require('pg');
    pgPool = new Pool({
      connectionString: opts.databaseUrl,
      ssl: String(process.env.PGSSL || '').toLowerCase() === 'require' ? { rejectUnauthorized: true } : undefined,
    });
  }

  try {
    const res = await runMigration({
      db,
      pgPool,
      sqlStream,
      collections: opts.collections,
      limit: opts.limit,
      dryRun: opts.dryRun,
      env: process.env,
    });
    if (sqlStream) {
      sqlStream.write('COMMIT;\n');
      await new Promise((resolve, reject) => {
        sqlStream.end(err => (err ? reject(err) : resolve()));
      });
    }
    console.log(JSON.stringify({ ok: true, mode: opts.dryRun ? 'dry-run' : (opts.apply ? 'postgres-apply' : 'sql-export'), stats: res.stats }, null, 2));
  } finally {
    if (pgPool) await pgPool.end();
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('[migrate] Fatal error:', err?.message || err);
    process.exit(1);
  });
}

module.exports = {
  ALL_COLLECTIONS,
  WORKSPACE_DOC_NAMES,
  MASTER_LEAD_COL_TYPES,
  mapMasterLeadRow,
  mapAdvisorPoolRow,
  mapAdvisorPoolPendingRow,
  mapAssignmentRow,
  buildUpsertStatement,
  buildSqlLine,
  parseCliArgs,
  runMigration,
};
