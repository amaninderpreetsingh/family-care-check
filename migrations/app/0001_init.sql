-- APP database: people, reviews, moderation, abuse and cost guards.
--
-- Times are UTC text exactly as JavaScript's toISOString() writes them
-- (2026-12-06T09:30:00.000Z), so they compare as text. In SQL use
-- strftime('%Y-%m-%dT%H:%M:%fZ','now'), never datetime('now').
-- facility_id is FacilityPage.facility_id. facility_slug is kept for links and cache purges.
-- *_json columns hold JSON. Hashes are lowercase hex.

-- People and tokens -------------------------------------------------------------

-- The only place an email address is kept (dev_outbox is local only).
CREATE TABLE users_emails (
  id INTEGER PRIMARY KEY,
  -- HMAC-SHA256 of the normalized address with EMAIL_HMAC_PEPPER.
  email_hmac TEXT NOT NULL UNIQUE CHECK (length(email_hmac) = 64 AND email_hmac NOT GLOB '*[^0-9a-f]*'),
  -- AES-GCM with EMAIL_ENC_KEY. NULL after a deletion request.
  email_ciphertext TEXT CHECK (email_ciphertext NOT LIKE '%@%'),
  verified_at TEXT,
  last_active_at TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE magic_tokens (
  token_sha256 TEXT PRIMARY KEY CHECK (length(token_sha256) = 64 AND token_sha256 NOT GLOB '*[^0-9a-f]*'),
  email_id INTEGER NOT NULL REFERENCES users_emails (id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('share', 'plan', 'facility_reply')),
  -- What the link opens: a submission_id, saved_plans.id or facility_contacts.id.
  subject_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) WITHOUT ROWID;
CREATE INDEX magic_tokens_email ON magic_tokens (email_id);
CREATE INDEX magic_tokens_expires ON magic_tokens (expires_at);

-- Reviews and replies -------------------------------------------------------------
-- status: pending (email not confirmed) -> awaiting_checks -> published,
-- or held_spike / held_checks (the owner decides) / removed.
-- Being negative is not a removal reason, so the list has no such value.

CREATE TABLE reviews (
  id INTEGER PRIMARY KEY,
  -- One "Share your experience" form. Its review and price report have the same value.
  submission_id TEXT NOT NULL UNIQUE,
  facility_id TEXT NOT NULL,
  facility_slug TEXT NOT NULL,
  email_id INTEGER REFERENCES users_emails (id) ON DELETE SET NULL,
  relationship TEXT NOT NULL CHECK (relationship IN ('resident', 'family_friend', 'former_staff', 'other')),
  from_year INTEGER,
  to_year INTEGER, -- NULL = still there
  -- {care, staff, communication, cleanliness, food, safety}: 1 to 5. Skipped topics are left out.
  ratings_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(ratings_json)),
  would_choose_again TEXT CHECK (would_choose_again IN ('yes', 'not_sure', 'no')),
  body TEXT NOT NULL,
  tip TEXT,
  display_name TEXT, -- NULL = anonymous
  -- First day it may be shown (YYYY-MM-DD). NULL = once checked.
  -- '9999-12-31' = after the move-out, date not confirmed yet.
  show_after TEXT CHECK (show_after GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'awaiting_checks', 'published', 'held_spike', 'held_checks', 'removed')),
  removal_reason TEXT CHECK (removal_reason IN ('names', 'personal_info', 'health_details', 'threats_hate', 'profanity',
    'spam_ads', 'wrong_place', 'insider', 'duplicate', 'author_request')),
  checks_json TEXT CHECK (json_valid(checks_json)),
  verified_at TEXT,
  published_at TEXT,
  is_test INTEGER NOT NULL DEFAULT 0 CHECK (is_test IN (0, 1)), -- 1 = made-up local fixture
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (status <> 'removed' OR removal_reason IS NOT NULL)
);
CREATE INDEX reviews_facility ON reviews (facility_id, status, created_at);
CREATE INDEX reviews_email ON reviews (email_id, facility_id, created_at);
CREATE INDEX reviews_status ON reviews (status, created_at);

CREATE TABLE price_reports (
  id INTEGER PRIMARY KEY,
  submission_id TEXT NOT NULL UNIQUE,
  facility_id TEXT NOT NULL,
  facility_slug TEXT NOT NULL,
  email_id INTEGER REFERENCES users_emails (id) ON DELETE SET NULL,
  stay_type TEXT CHECK (stay_type IN ('long_term', 'short_term_rehab', 'assisted_living', 'memory_care')),
  rate_cents INTEGER CHECK (rate_cents >= 0),
  rate_period TEXT CHECK (rate_period IN ('day', 'month')),
  extra_cents INTEGER CHECK (extra_cents >= 0),
  payer TEXT CHECK (payer IN ('own_money', 'medi_cal', 'medicare', 'insurance', 'mix')),
  last_increase TEXT,
  bill_month TEXT CHECK (bill_month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  bill_r2_key TEXT, -- PRIVATE bucket. NULL once the photo is deleted.
  bill_verified INTEGER NOT NULL DEFAULT 0 CHECK (bill_verified IN (0, 1)),
  extraction_json TEXT CHECK (json_valid(extraction_json)),
  -- The columns below work as in reviews.
  show_after TEXT CHECK (show_after GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'awaiting_checks', 'published', 'held_spike', 'held_checks', 'removed')),
  removal_reason TEXT CHECK (removal_reason IN ('names', 'personal_info', 'health_details', 'threats_hate', 'profanity',
    'spam_ads', 'wrong_place', 'insider', 'duplicate', 'author_request')),
  checks_json TEXT CHECK (json_valid(checks_json)),
  verified_at TEXT,
  published_at TEXT,
  is_test INTEGER NOT NULL DEFAULT 0 CHECK (is_test IN (0, 1)), -- 1 = made-up local fixture
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (status <> 'removed' OR removal_reason IS NOT NULL),
  CHECK (rate_cents IS NULL OR rate_period IS NOT NULL)
);
CREATE INDEX price_reports_facility ON price_reports (facility_id, status, created_at);
CREATE INDEX price_reports_email ON price_reports (email_id, facility_id, created_at);
CREATE INDEX price_reports_status ON price_reports (status, created_at);

-- Our own "What families say" summary. Only summaries that passed every check are stored.
CREATE TABLE review_summaries (
  facility_id TEXT PRIMARY KEY,
  summary_json TEXT NOT NULL CHECK (json_valid(summary_json)),
  review_count INTEGER NOT NULL,
  model TEXT NOT NULL,
  generated_at TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE facility_contacts (
  id INTEGER PRIMARY KEY,
  facility_id TEXT NOT NULL,
  facility_slug TEXT NOT NULL,
  contact_name TEXT NOT NULL,
  contact_role TEXT,
  email_id INTEGER REFERENCES users_emails (id) ON DELETE SET NULL,
  -- The code the owner reads out to the public phone number on the state record.
  code_sha256 TEXT,
  code_expires_at TEXT,
  verified_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX facility_contacts_facility ON facility_contacts (facility_id);
CREATE INDEX facility_contacts_email ON facility_contacts (email_id);

CREATE TABLE facility_replies (
  id INTEGER PRIMARY KEY,
  review_id INTEGER NOT NULL UNIQUE REFERENCES reviews (id) ON DELETE CASCADE, -- one reply per review
  contact_id INTEGER REFERENCES facility_contacts (id) ON DELETE SET NULL,
  body TEXT NOT NULL,
  -- Replies come from a confirmed contact, so they start at awaiting_checks.
  status TEXT NOT NULL DEFAULT 'awaiting_checks'
    CHECK (status IN ('awaiting_checks', 'published', 'held_checks', 'removed')),
  removal_reason TEXT CHECK (removal_reason IN ('names', 'personal_info', 'health_details', 'threats_hate', 'profanity',
    'spam_ads', 'wrong_place', 'author_request')),
  checks_json TEXT CHECK (json_valid(checks_json)),
  published_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (status <> 'removed' OR removal_reason IS NOT NULL)
);
CREATE INDEX facility_replies_status ON facility_replies (status, created_at);
CREATE INDEX facility_replies_contact ON facility_replies (contact_id);

-- Reports and moderation ------------------------------------------------------------

CREATE TABLE reports (
  id INTEGER PRIMARY KEY,
  facility_id TEXT,
  facility_slug TEXT,
  object_type TEXT NOT NULL CHECK (object_type IN ('page', 'ai_item', 'review', 'price_report', 'facility_reply')),
  object_id TEXT,
  reporter TEXT NOT NULL DEFAULT 'user' CHECK (reporter IN ('user', 'facility')),
  reason TEXT NOT NULL,
  details TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  resolution TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX reports_status ON reports (status, created_at);

CREATE TABLE correction_requests (
  id INTEGER PRIMARY KEY,
  facility_id TEXT NOT NULL,
  facility_slug TEXT NOT NULL,
  requester TEXT NOT NULL DEFAULT 'user' CHECK (requester IN ('user', 'facility')),
  email_id INTEGER REFERENCES users_emails (id) ON DELETE SET NULL,
  field TEXT NOT NULL,
  claim TEXT NOT NULL,
  evidence_url TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'corrected', 'declined')),
  -- Shown at /corrections, unlike the claim.
  public_note TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX correction_requests_status ON correction_requests (status, created_at);
CREATE INDEX correction_requests_email ON correction_requests (email_id);

-- Hides one item from the site until lifted_at is set.
CREATE TABLE suppressions (
  id INTEGER PRIMARY KEY,
  facility_id TEXT NOT NULL,
  object_type TEXT NOT NULL
    CHECK (object_type IN ('ai_item', 'review', 'price_report', 'facility_reply', 'review_summary')),
  object_id TEXT NOT NULL,
  -- What people wrote can only be hidden for a removal_reason, as in reviews.
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  lifted_at TEXT,
  CHECK (object_type IN ('ai_item', 'review_summary') OR reason IN ('names', 'personal_info', 'health_details',
    'threats_hate', 'profanity', 'spam_ads', 'wrong_place', 'insider', 'duplicate', 'author_request'))
);
CREATE UNIQUE INDEX suppressions_active ON suppressions (facility_id, object_type, object_id) WHERE lifted_at IS NULL;

-- Append-only. Rows can't be erased, so never put review text, names or emails here.
CREATE TABLE moderation_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  actor TEXT NOT NULL, -- 'owner' or a job name
  object_type TEXT NOT NULL,
  object_id TEXT NOT NULL,
  facility_id TEXT,
  action TEXT NOT NULL,
  reason TEXT,
  details_json TEXT CHECK (json_valid(details_json))
);
CREATE INDEX moderation_log_object ON moderation_log (object_type, object_id);

CREATE TRIGGER moderation_log_no_update BEFORE UPDATE ON moderation_log
BEGIN
  SELECT RAISE(ABORT, 'moderation_log is append-only');
END;

CREATE TRIGGER moderation_log_no_delete BEFORE DELETE ON moderation_log
BEGIN
  SELECT RAISE(ABORT, 'moderation_log is append-only');
END;

-- INSERT OR REPLACE deletes the old row without firing the delete trigger.
CREATE TRIGGER moderation_log_no_replace BEFORE INSERT ON moderation_log
WHEN EXISTS (SELECT 1 FROM moderation_log WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'moderation_log is append-only');
END;

-- Live-feature state ------------------------------------------------------------------

-- Not used at launch. Kept for 24 hours at most.
CREATE TABLE web_review_cache (
  facility_id TEXT PRIMARY KEY,
  result_json TEXT NOT NULL CHECK (json_valid(result_json)),
  model TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  -- 1 day, plus a second for rounding.
  CHECK (julianday(expires_at) - julianday(created_at) <= 1.00001)
) WITHOUT ROWID;

CREATE TABLE budget_counters (
  day TEXT NOT NULL, -- UTC, YYYY-MM-DD
  feature TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  cost_micro_usd INTEGER NOT NULL DEFAULT 0, -- 1,000,000 = $1
  PRIMARY KEY (day, feature)
) WITHOUT ROWID;

-- The guards delete expired rows on every check.
CREATE TABLE rate_limits (
  bucket TEXT NOT NULL, -- e.g. share.ip
  -- A daily-salted IP hash, an email_hmac or a facility_id. Never an IP address or email.
  key TEXT NOT NULL,
  window_start TEXT NOT NULL,
  count INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (bucket, key, window_start)
) WITHOUT ROWID;
CREATE INDEX rate_limits_expires ON rate_limits (expires_at);

-- Other ---------------------------------------------------------------------------------

CREATE TABLE saved_plans (
  id TEXT PRIMARY KEY, -- opaque and random
  email_id INTEGER NOT NULL REFERENCES users_emails (id) ON DELETE CASCADE,
  -- The link's ?t= token. It works until expires_at, unlike a magic_tokens row.
  token_sha256 TEXT NOT NULL CHECK (length(token_sha256) = 64 AND token_sha256 NOT GLOB '*[^0-9a-f]*'),
  plan_json TEXT NOT NULL CHECK (json_valid(plan_json)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX saved_plans_email ON saved_plans (email_id);
CREATE INDEX saved_plans_expires ON saved_plans (expires_at);

CREATE TABLE disposable_domains (
  domain TEXT PRIMARY KEY CHECK (domain = lower(domain))
) WITHOUT ROWID;

CREATE TABLE uploads (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('hcai', 'dhcs', 'cdph_listing')),
  r2_key TEXT NOT NULL UNIQUE, -- RAW bucket
  filename TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded', 'processed', 'failed')),
  error TEXT,
  uploaded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  processed_at TEXT
);

-- Emails "sent" while FAKE_EXTERNALS=1. Always empty on the live site.
CREATE TABLE dev_outbox (
  id INTEGER PRIMARY KEY,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  text TEXT NOT NULL,
  html TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Caps and thresholds. The types are in src/lib/models/app.ts.
CREATE TABLE config (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  note TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) WITHOUT ROWID;

INSERT INTO config (key, value_json, note) VALUES
  ('cap.web_reviews', '300', 'Web-review summaries per day (UTC). 0 turns the feature off.'),
  ('cap.discharge', '300', 'Discharge photo reads per day (UTC). 0 turns the feature off.'),
  ('cap.bills', '100', 'Bill photo reads per day (UTC). 0 turns the feature off.'),
  ('limit.web_reviews.ip', '{"max":10,"per":"day"}', 'Web-review summaries per visitor'),
  ('limit.discharge.ip', '{"max":5,"per":"hour"}', 'Discharge photo reads per visitor'),
  ('limit.share.ip', '{"max":5,"per":"day"}', 'Share submissions per visitor'),
  ('limit.share.email', '{"max":3,"per":"day"}', 'Share submissions per email address'),
  ('limit.share.facility', '{"max":20,"per":"day"}', 'Share submissions per facility'),
  ('limit.plan_save.ip', '{"max":10,"per":"day"}', 'Saved plans per visitor'),
  ('limit.plan_save.email', '{"max":3,"per":"day"}', 'Saved plans per email address'),
  ('limit.corrections.ip', '{"max":10,"per":"day"}', 'Correction requests per visitor'),
  ('limit.reports.ip', '{"max":10,"per":"day"}', 'Error and review reports per visitor'),
  ('limit.facility_reply.ip', '{"max":20,"per":"day"}', 'Facility replies per visitor'),
  ('spike', '{"max_24h":3,"mean_multiple":5,"mean_days":90}',
    'Hold new reviews when a facility gets more than max_24h in 24 hours, or more than mean_multiple times its daily mean over mean_days'),
  ('small_home', '{"max_beds":6,"min_reports":3}',
    'Homes with up to max_beds beds show reviews and prices only after min_reports reports');
