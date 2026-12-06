-- Portable PostgreSQL Schema for Click Contacts / Click Suite (AWS RDS / Aurora / Supabase)

CREATE TABLE IF NOT EXISTS master_leads (
  id                  TEXT PRIMARY KEY,
  idempotency_key     TEXT UNIQUE,
  first_name          TEXT,
  last_name           TEXT,
  full_name           TEXT,
  email               TEXT,
  phone               TEXT,
  title               TEXT,
  company             TEXT,
  city                TEXT,
  state               CHAR(2),
  zip                 TEXT,
  property_address    TEXT,
  property_pid        TEXT,
  co_owner            TEXT,
  home_value          BIGINT,
  estimated_aum       TEXT,
  lat                 DOUBLE PRECISION,
  lng                 DOUBLE PRECISION,
  coords_approximate  BOOLEAN DEFAULT FALSE,
  vertical            TEXT DEFAULT 'real_estate',
  verticals           TEXT[] DEFAULT ARRAY['real_estate'],
  niche_id            TEXT,
  re_niche_id         TEXT,
  deal_side           TEXT DEFAULT 'Listing',
  status              TEXT DEFAULT 'New',
  enrichment_status   TEXT DEFAULT 'pending',
  enrichment_sources  TEXT[] DEFAULT ARRAY[]::TEXT[],
  ownership_status    TEXT DEFAULT 'unassigned',
  current_owner_uid   TEXT,
  fit_score           INTEGER,
  timing_score        INTEGER,
  priority_score      INTEGER,
  signals             JSONB DEFAULT '{}'::jsonb,
  reason_codes        TEXT[] DEFAULT ARRAY[]::TEXT[],
  raw_payload         JSONB DEFAULT '{}'::jsonb,
  source              TEXT,
  created_at          TIMESTAMPTZ DEFAULT NOW(),
  updated_at          TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_master_leads_vertical_phone ON master_leads (vertical, phone);
CREATE INDEX IF NOT EXISTS idx_master_leads_vertical_email ON master_leads (vertical, email);
CREATE INDEX IF NOT EXISTS idx_master_leads_owner ON master_leads (current_owner_uid);

CREATE TABLE IF NOT EXISTS advisor_pool (
  uid                  TEXT PRIMARY KEY,
  email                TEXT UNIQUE NOT NULL,
  app                  TEXT DEFAULT 'click_contacts',
  vertical             TEXT DEFAULT 'real_estate',
  firm_name            TEXT,
  niche_ids            TEXT[] DEFAULT ARRAY[]::TEXT[],
  licensed_states      TEXT[] DEFAULT ARRAY[]::TEXT[],
  service_states       TEXT[] DEFAULT ARRAY['ALL']::TEXT[],
  target_aum_bands     TEXT[] DEFAULT ARRAY[]::TEXT[],
  active_lead_cap      INTEGER DEFAULT 25,
  active_lead_count    INTEGER DEFAULT 0,
  calendar_capacity    INTEGER DEFAULT 8,
  cap_policy           TEXT DEFAULT 'hard',
  eligible_for_routing BOOLEAN DEFAULT FALSE,
  created_at           TIMESTAMPTZ DEFAULT NOW(),
  updated_at           TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS lead_assignments (
  id                 TEXT PRIMARY KEY,
  master_lead_id     TEXT NOT NULL REFERENCES master_leads(id),
  owner_uid          TEXT NOT NULL,
  ownership_status   TEXT NOT NULL DEFAULT 'active',
  status             TEXT DEFAULT 'new',
  advisor_status     TEXT,
  outcome            TEXT,
  reply_type         TEXT,
  reply_outcome      TEXT,
  priority_score     INTEGER,
  sla_deadline       TIMESTAMPTZ,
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
  secrets     JSONB NOT NULL DEFAULT '{}'::jsonb, -- Encrypt with KMS/Vault before storage
  updated_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS click_analytics (
  uid         TEXT PRIMARY KEY,
  handoffs    JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at  TIMESTAMPTZ DEFAULT NOW()
);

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

CREATE INDEX IF NOT EXISTS idx_advisor_pool_service_states
  ON advisor_pool USING GIN (service_states)
  WHERE eligible_for_routing = TRUE;

CREATE TABLE IF NOT EXISTS routing_logs (
  id         BIGSERIAL PRIMARY KEY,
  event      TEXT NOT NULL,
  agent_id   TEXT,
  owner_uid  TEXT,
  payload    JSONB DEFAULT '{}'::jsonb,
  ts         TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_routing_logs_ts ON routing_logs (ts DESC);
