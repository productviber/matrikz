-- Migration 0023: Persist dispatch correlations in D1
--
-- The closed-loop attribution system was storing dispatch correlations
-- only in KV with a 30-day TTL, making historical attribution queries
-- impossible and losing correlations for long-running campaigns.
--
-- This table mirrors what saveDispatchCorrelation() writes to KV but
-- with permanent storage. The closedLoop.ts module should write to
-- both KV (for hot-path lookups) and this table (for audit/history).

CREATE TABLE IF NOT EXISTS dispatch_correlations (
  correlation_id   TEXT    NOT NULL PRIMARY KEY,
  tenant_id        TEXT    NOT NULL,
  subject_id       TEXT    NOT NULL,
  action_type      TEXT    NOT NULL,
  campaign_id      TEXT    NOT NULL,
  step_id          TEXT    NOT NULL,
  channel          TEXT    NOT NULL,
  contact_id       TEXT    NOT NULL,
  journey_id       TEXT,
  schedule_at      INTEGER,
  metadata_json    TEXT,
  created_at       INTEGER NOT NULL,
  outcome_received INTEGER,
  outcome_at       INTEGER
);

CREATE INDEX IF NOT EXISTS idx_dispatch_correlations_tenant
  ON dispatch_correlations (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_dispatch_correlations_contact
  ON dispatch_correlations (contact_id, tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_dispatch_correlations_campaign
  ON dispatch_correlations (campaign_id, tenant_id, created_at DESC);
