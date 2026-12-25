-- Migration 0024: More than one brand
--
-- A brand is something we promote by email: Visibility, and whatever comes next.
-- It is not a catalogue item. Prices, stock and other facts about things a shop
-- sells belong to uni-cloud's product truth engine, not here.
--
-- Additive: everything that exists now belongs to 'visibility', and the worker
-- that was running before this migration keeps working after it.

CREATE TABLE IF NOT EXISTS brands (
  slug             TEXT    NOT NULL PRIMARY KEY,
  name             TEXT    NOT NULL,
  status           TEXT    NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused')),
  sender_name      TEXT,             -- NULL on 'visibility' means FROM_NAME / FROM_EMAIL
  sender_email     TEXT,
  reply_to         TEXT,
  sign_off         TEXT,
  home_url         TEXT,
  app_url          TEXT,
  pricing_url      TEXT,
  event_token_hash TEXT,             -- SHA-256; the token itself is shown once and never stored
  paused_at        INTEGER,
  created_at       INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at       INTEGER NOT NULL DEFAULT (unixepoch())
);

INSERT OR IGNORE INTO brands (slug, name, status) VALUES ('visibility', 'Visibility', 'active');

ALTER TABLE email_sequences ADD COLUMN brand TEXT NOT NULL DEFAULT 'visibility';
ALTER TABLE outbound_campaigns ADD COLUMN brand TEXT NOT NULL DEFAULT 'visibility';

CREATE INDEX IF NOT EXISTS idx_sequences_brand_trigger ON email_sequences(brand, trigger_event);

-- Edited emails. Saving adds a row and retires the previous one, so earlier
-- wording is never lost.
CREATE TABLE IF NOT EXISTS email_templates (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  brand        TEXT    NOT NULL,
  template_key TEXT    NOT NULL,
  subject      TEXT,                 -- NULL keeps the subject the step already uses
  html         TEXT    NOT NULL,
  is_live      INTEGER NOT NULL DEFAULT 1,
  created_at   INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_email_templates_live
  ON email_templates(brand, template_key) WHERE is_live = 1;
CREATE INDEX IF NOT EXISTS idx_email_templates_history
  ON email_templates(brand, template_key, id);

-- Where each person stands with each brand other than Visibility, whose
-- contacts stay in marketing_contacts. Someone can be a customer of one and a
-- prospect for another.
CREATE TABLE IF NOT EXISTS brand_contacts (
  brand             TEXT    NOT NULL,
  email             TEXT    NOT NULL,
  status            TEXT    NOT NULL,
  source            TEXT,
  plan              TEXT,
  metadata          TEXT,
  first_seen_at     INTEGER NOT NULL DEFAULT (unixepoch()),
  converted_at      INTEGER,
  last_engaged_at   INTEGER,
  updated_at        INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (brand, email)
);

CREATE INDEX IF NOT EXISTS idx_brand_contacts_status ON brand_contacts(brand, status);
CREATE INDEX IF NOT EXISTS idx_brand_contacts_email ON brand_contacts(email);
