-- Portable PostgreSQL Schema for Click Contacts / Click Suite (AWS RDS / Aurora / Supabase)
-- Synced with canonical 27 Property Specs (functions/lib/property_specs.js),
-- Stripe billing lifecycle, advisor pool routing shards, and workspace persistence.

CREATE TABLE IF NOT EXISTS master_leads (
  id                           TEXT PRIMARY KEY,
  idempotency_key              TEXT UNIQUE,
  first_name                   TEXT,
  last_name                    TEXT,
  full_name                    TEXT,
  email                        TEXT,
  phone                        TEXT,
  title                        TEXT,
  company                      TEXT,
  city                         TEXT,
  state                        CHAR(2),
  zip                          TEXT,
  property_address             TEXT,
  property_pid                 TEXT,
  co_owner                     TEXT,
  home_value                   BIGINT,
  estimated_aum                TEXT,
  lat                          DOUBLE PRECISION,
  lng                          DOUBLE PRECISION,
  coords_approximate           BOOLEAN DEFAULT FALSE,
  vertical                     TEXT DEFAULT 'real_estate',
  verticals                    TEXT[] DEFAULT ARRAY['real_estate'],
  niche_id                     TEXT,
  re_niche_id                  TEXT,
  deal_side                    TEXT DEFAULT 'Listing',
  status                       TEXT DEFAULT 'New',
  enrichment_status            TEXT DEFAULT 'pending',
  enrichment_sources           TEXT[] DEFAULT ARRAY[]::TEXT[],
  ownership_status             TEXT DEFAULT 'unassigned',
  current_owner_uid            TEXT,
  fit_score                    INTEGER,
  timing_score                 INTEGER,
  priority_score               INTEGER,
  -- Canonical 27 Real Estate Property Specs (functions/lib/property_specs.js)
  sqft                         INTEGER,
  beds                         NUMERIC(4,1),
  baths                        NUMERIC(4,2),
  stories                      NUMERIC(3,1),
  garage_spaces                INTEGER,
  build_year                   INTEGER,
  lot_sqft                     INTEGER,
  lot_acres                    NUMERIC(10,2),
  property_type                TEXT,
  land_value                   BIGINT,
  building_value               BIGINT,
  annual_tax                   BIGINT,
  tax_delinquent_year          TEXT,
  sale_price                   BIGINT,
  sale_date                    TEXT,
  sale_deed_type               TEXT,
  years_owned                  INTEGER,
  homestead_status             TEXT,
  owner_occupied               BOOLEAN,
  subdivision                  TEXT,
  school_district              TEXT,
  estimated_equity             BIGINT,
  equity_percent               NUMERIC(5,1),
  open_mortgage_balance        BIGINT,
  avm_value                    BIGINT,
  property_details_source      TEXT,
  property_details_enriched_at TIMESTAMPTZ,
  signals                      JSONB DEFAULT '[]'::jsonb,
  reason_codes                 TEXT[] DEFAULT ARRAY[]::TEXT[],
  raw_payload                  JSONB DEFAULT '{}'::jsonb,
  source                       TEXT,
  created_at                   TIMESTAMPTZ DEFAULT NOW(),
  updated_at                   TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_master_leads_vertical_phone ON master_leads (vertical, phone);
CREATE INDEX IF NOT EXISTS idx_master_leads_vertical_email ON master_leads (vertical, email);
CREATE INDEX IF NOT EXISTS idx_master_leads_owner ON master_leads (current_owner_uid);
CREATE INDEX IF NOT EXISTS idx_master_leads_state_city ON master_leads (state, city);
CREATE INDEX IF NOT EXISTS idx_master_leads_property_type ON master_leads (property_type) WHERE property_type IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_master_leads_estimated_equity ON master_leads (estimated_equity DESC) WHERE estimated_equity IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_master_leads_tax_delinquent ON master_leads (tax_delinquent_year) WHERE tax_delinquent_year IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_master_leads_build_year ON master_leads (build_year) WHERE build_year IS NOT NULL;

CREATE TABLE IF NOT EXISTS advisor_pool (
  uid                    TEXT PRIMARY KEY,
  email                  TEXT UNIQUE NOT NULL,
  app                    TEXT DEFAULT 'click_contacts',
  vertical               TEXT DEFAULT 'real_estate',
  firm_name              TEXT,
  geography              TEXT,
  niche_ids              TEXT[] DEFAULT ARRAY[]::TEXT[],
  top_niche              TEXT,
  niche_score            INTEGER,
  niche_discovered_at    TIMESTAMPTZ,
  niche_source           TEXT,
  licensed_states        TEXT[] DEFAULT ARRAY[]::TEXT[],
  service_states         TEXT[] DEFAULT ARRAY['ALL']::TEXT[],
  target_aum_bands       TEXT[] DEFAULT ARRAY[]::TEXT[],
  plan                   TEXT DEFAULT 'solo',
  routing_tier           TEXT DEFAULT 'standard',
  active_lead_cap        INTEGER DEFAULT 25,
  active_lead_count      INTEGER DEFAULT 0,
  calendar_capacity      INTEGER DEFAULT 8,
  cap_policy             TEXT DEFAULT 'hard',
  eligible_for_routing   BOOLEAN DEFAULT FALSE,
  stripe_session_id      TEXT,
  stripe_customer_id     TEXT,
  stripe_subscription_id TEXT,
  subscription_status    TEXT,
  cancel_at_period_end   BOOLEAN DEFAULT FALSE,
  current_period_end     TIMESTAMPTZ,
  billing_updated_at     TIMESTAMPTZ,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_advisor_pool_service_states
  ON advisor_pool USING GIN (service_states)
  WHERE eligible_for_routing = TRUE;
CREATE INDEX IF NOT EXISTS idx_advisor_pool_stripe_customer ON advisor_pool (stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_advisor_pool_stripe_sub ON advisor_pool (stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS advisor_pool_pending (
  email_key              TEXT PRIMARY KEY,
  email                  TEXT UNIQUE NOT NULL,
  status                 TEXT DEFAULT 'pending_gmail',
  stripe_session_id      TEXT,
  stripe_customer_id     TEXT,
  stripe_subscription_id TEXT,
  subscription_status    TEXT,
  cancel_at_period_end   BOOLEAN DEFAULT FALSE,
  current_period_end     TIMESTAMPTZ,
  plan                   TEXT DEFAULT 'solo',
  amount_paid_cents      INTEGER DEFAULT 0,
  source                 TEXT DEFAULT 'stripe_checkout',
  app                    TEXT DEFAULT 'click_contacts',
  vertical               TEXT DEFAULT 'real_estate',
  cohort                 TEXT DEFAULT 'Cohort-2-2026',
  niche_ids              TEXT[] DEFAULT ARRAY[]::TEXT[],
  licensed_states        TEXT[] DEFAULT ARRAY[]::TEXT[],
  service_states         TEXT[] DEFAULT ARRAY['ALL']::TEXT[],
  active_lead_cap        INTEGER DEFAULT 25,
  calendar_capacity      INTEGER DEFAULT 8,
  eligible_for_routing   BOOLEAN DEFAULT FALSE,
  routing_tier           TEXT DEFAULT 'standard',
  firm_name              TEXT,
  geography              TEXT,
  billing_updated_at     TIMESTAMPTZ,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_advisor_pool_pending_customer ON advisor_pool_pending (stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_advisor_pool_pending_sub ON advisor_pool_pending (stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS lead_assignments (
  id                 TEXT PRIMARY KEY,
  master_lead_id     TEXT REFERENCES master_leads(id) ON DELETE SET NULL,
  owner_uid          TEXT NOT NULL,
  ownership_status   TEXT NOT NULL DEFAULT 'active',
  assigned_by        TEXT DEFAULT 'RoutingOrchestrator_v1',
  status             TEXT DEFAULT 'new',
  advisor_status     TEXT,
  outcome            TEXT,
  reply_type         TEXT,
  reply_outcome      TEXT,
  notes              TEXT,
  priority_score     INTEGER,
  sla_deadline       TIMESTAMPTZ,
  extra              JSONB DEFAULT '{}'::jsonb,
  assigned_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at         TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_assignments_owner_status ON lead_assignments (owner_uid, ownership_status);
CREATE INDEX IF NOT EXISTS idx_assignments_lead ON lead_assignments (master_lead_id, ownership_status);

CREATE TABLE IF NOT EXISTS routing_queue (
  id               TEXT PRIMARY KEY,
  master_lead_id   TEXT NOT NULL REFERENCES master_leads(id),
  idempotency_key  TEXT,
  source           TEXT,
  status           TEXT NOT NULL DEFAULT 'pending',
  priority         INTEGER DEFAULT 50,
  attempts         INTEGER DEFAULT 0,
  locked_by        TEXT,
  locked_until     TIMESTAMPTZ,
  assigned_to      TEXT,
  created_at       TIMESTAMPTZ DEFAULT NOW(),
  updated_at       TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_routing_queue_status_created ON routing_queue (status, created_at);

CREATE TABLE IF NOT EXISTS crm_secrets (
  uid         TEXT PRIMARY KEY,
  secrets     JSONB NOT NULL DEFAULT '{}'::jsonb, -- Envelope encrypted via AES-256-GCM (functions/lib/secrets_crypto.js)
  updated_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS click_analytics (
  uid         TEXT PRIMARY KEY,
  handoffs    JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_workspace_docs (
  uid         TEXT NOT NULL,
  doc_name    TEXT NOT NULL,
  data        JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at  TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (uid, doc_name)
);

CREATE TABLE IF NOT EXISTS advisor_settings (
  uid                     TEXT PRIMARY KEY,
  booking_link            TEXT,
  active_vertical         TEXT DEFAULT 'real_estate',
  booking_link_updated_at TIMESTAMPTZ,
  vertical_updated_at     TIMESTAMPTZ,
  extra                   JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at              TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS outreach_outcomes (
  id                   TEXT PRIMARY KEY,
  advisor_uid          TEXT NOT NULL,
  prospect_id          TEXT,
  niche_id             TEXT,
  channel              TEXT,
  stage                TEXT,
  angle                TEXT,
  variant_chosen       TEXT,
  edited_before_send   BOOLEAN DEFAULT FALSE,
  sent                 BOOLEAN DEFAULT FALSE,
  outcome              TEXT,
  reply_type           TEXT,
  reply_classification TEXT,
  ts                   TIMESTAMPTZ DEFAULT NOW(),
  created_at           TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outreach_outcomes_uid ON outreach_outcomes (advisor_uid, created_at DESC);

CREATE TABLE IF NOT EXISTS funnel_events (
  id          BIGSERIAL PRIMARY KEY,
  advisor_uid TEXT,
  event       TEXT NOT NULL,
  app         TEXT DEFAULT 'click-contacts',
  payload     JSONB DEFAULT '{}'::jsonb,
  ts          TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_funnel_events_ts ON funnel_events (ts);
CREATE INDEX IF NOT EXISTS idx_funnel_events_uid ON funnel_events (advisor_uid, ts);

CREATE TABLE IF NOT EXISTS routing_logs (
  id         BIGSERIAL PRIMARY KEY,
  event      TEXT NOT NULL,
  agent_id   TEXT,
  owner_uid  TEXT,
  payload    JSONB DEFAULT '{}'::jsonb,
  ts         TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_routing_logs_ts ON routing_logs (ts DESC);

CREATE TABLE IF NOT EXISTS rate_limit_counters (
  uid         TEXT NOT NULL,
  action      TEXT NOT NULL,
  bucket      TEXT NOT NULL,
  count       INTEGER NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (uid, action, bucket)
);

CREATE TABLE IF NOT EXISTS suppression_registry (
  id             TEXT PRIMARY KEY,
  owner_uid      TEXT NOT NULL,
  master_lead_id TEXT,
  prospect_id    TEXT,
  assignment_id  TEXT,
  phone          TEXT,
  email          TEXT,
  reason         TEXT DEFAULT 'tcpa_opt_out',
  notes          TEXT,
  suppressed_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_suppression_owner ON suppression_registry (owner_uid, suppressed_at DESC);
CREATE INDEX IF NOT EXISTS idx_suppression_phone ON suppression_registry (phone) WHERE phone IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_suppression_email ON suppression_registry (email) WHERE email IS NOT NULL;
