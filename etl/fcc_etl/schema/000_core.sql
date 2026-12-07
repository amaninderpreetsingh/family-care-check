-- Core work-database tables. Source tables live in each job's own NNN_*.sql.
-- Dates are YYYY-MM-DD, times are ISO 8601 UTC, booleans are 0/1.

-- Provenance and runs ---------------------------------------------------------

-- One row per source and file. Fetching the same bytes again updates its url, dates and etag.
CREATE TABLE source_releases (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL, -- cms, cdss, cdph, ...
  release_label TEXT,
  published_date TEXT, -- the agency's date, shown as "data as of"
  url TEXT NOT NULL,
  http_date TEXT,
  etag TEXT,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  fetched_at TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('fetched', 'loaded', 'failed', 'superseded')),
  UNIQUE (sha256, source) -- sha256 first: snapshot.py also looks it up alone
);

CREATE TABLE job_runs (
  id INTEGER PRIMARY KEY,
  job TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'failed')),
  message TEXT,
  stats TEXT -- JSON
);
CREATE INDEX job_runs_job ON job_runs (job, started_at);

-- Identity --------------------------------------------------------------------

-- A physical address. One place can hold several licenses over time.
CREATE TABLE places (
  id INTEGER PRIMARY KEY,
  address_norm TEXT NOT NULL,
  street TEXT,
  city TEXT,
  state TEXT NOT NULL,
  zip TEXT,
  county TEXT,
  lat REAL,
  lng REAL,
  geocode_source TEXT,
  geocode_quality TEXT
);
CREATE INDEX places_address ON places (address_norm);

CREATE TABLE facilities (
  id TEXT PRIMARY KEY, -- our own stable key, never an agency's id
  place_id INTEGER REFERENCES places (id),
  kind TEXT NOT NULL CHECK (kind IN ('snf', 'rcfe')),
  scope TEXT NOT NULL CHECK (scope IN ('ca_full', 'us_cms')),
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  state TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'pending', 'probation')),
  opened_on TEXT,
  closed_on TEXT,
  capacity INTEGER,
  phone TEXT,
  medicare INTEGER,
  medicaid INTEGER,
  data_changed_at TEXT
);
CREATE INDEX facilities_place ON facilities (place_id);

CREATE TABLE facility_ids (
  id_type TEXT NOT NULL CHECK (
    id_type IN ('cms_ccn', 'cdph_facid', 'hcai_oshpd', 'cdss_license', 'google_place_id')
  ),
  id_value TEXT NOT NULL, -- text: CCNs can start with 0 or hold letters
  facility_id TEXT NOT NULL REFERENCES facilities (id),
  valid_from TEXT,
  valid_to TEXT,
  source TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 1,
  PRIMARY KEY (id_type, id_value, facility_id)
);
-- An agency's id belongs to one facility. A Google place can be shared by an old and a new license.
CREATE UNIQUE INDEX facility_ids_agency ON facility_ids (id_type, id_value) WHERE id_type <> 'google_place_id';
CREATE INDEX facility_ids_facility ON facility_ids (facility_id);

-- Owner changes: the same home under an old and a new license.
CREATE TABLE license_succession (
  old_facility_id TEXT NOT NULL REFERENCES facilities (id),
  new_facility_id TEXT NOT NULL REFERENCES facilities (id),
  changed_on TEXT,
  evidence TEXT NOT NULL, -- JSON
  confidence REAL NOT NULL,
  confirmed_by TEXT, -- 'auto' or 'owner'. NULL: waiting in admin_queue, not shown.
  confirmed_at TEXT,
  PRIMARY KEY (old_facility_id, new_facility_id),
  CHECK (old_facility_id <> new_facility_id)
);

-- The window each source covers for a facility: "inspections since ...".
CREATE TABLE facility_coverage (
  facility_id TEXT NOT NULL REFERENCES facilities (id),
  source TEXT NOT NULL,
  earliest_record_date TEXT,
  latest_record_date TEXT,
  our_history_start TEXT,
  note TEXT,
  PRIMARY KEY (facility_id, source)
);

-- Documents and summaries -----------------------------------------------------

-- A changed report is a new row, so old summaries keep their exact source text.
CREATE TABLE source_documents (
  id INTEGER PRIMARY KEY,
  facility_id TEXT REFERENCES facilities (id),
  release_id INTEGER REFERENCES source_releases (id),
  kind TEXT NOT NULL, -- cdss_report, chf_1424, chf_2567
  source_key TEXT NOT NULL, -- the agency's id for this document
  source_url TEXT NOT NULL,
  r2_key TEXT,
  report_date TEXT,
  fetched_at TEXT NOT NULL,
  text_sha256 TEXT NOT NULL,
  text_body TEXT NOT NULL,
  sentences TEXT NOT NULL, -- JSON [{"id": "s1", "text": "..."}], numbered in order
  UNIQUE (kind, source_key, text_sha256)
);
CREATE INDEX source_documents_facility ON source_documents (facility_id);

CREATE TABLE summaries (
  id INTEGER PRIMARY KEY,
  document_id INTEGER NOT NULL REFERENCES source_documents (id),
  text_sha256 TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  model TEXT NOT NULL,
  bottom_line TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'passed', 'failed', 'superseded')),
  checks TEXT, -- JSON [{"name": "...", "passed": true}]
  created_at TEXT NOT NULL,
  checked_at TEXT,
  UNIQUE (document_id, text_sha256, prompt_version)
);

-- Only items whose "check" is passed are ever published.
CREATE TABLE summary_items (
  id INTEGER PRIMARY KEY,
  summary_id INTEGER NOT NULL REFERENCES summaries (id),
  ordinal INTEGER NOT NULL,
  allegation TEXT, -- the allegation heading it belongs under
  plain_text TEXT NOT NULL,
  topic TEXT,
  harm_level TEXT,
  "check" TEXT NOT NULL DEFAULT 'pending' CHECK ("check" IN ('pending', 'passed', 'failed')),
  checks TEXT, -- JSON, as in summaries
  UNIQUE (summary_id, ordinal)
);

-- quote_text is copied from source_documents.sentences, never from model output.
CREATE TABLE summary_quotes (
  summary_item_id INTEGER NOT NULL REFERENCES summary_items (id),
  sentence_id TEXT NOT NULL,
  quote_text TEXT NOT NULL,
  PRIMARY KEY (summary_item_id, sentence_id)
);

-- Output ----------------------------------------------------------------------

-- Built models. Publish the rows where published_hash IS NOT hash.
CREATE TABLE page_outputs (
  kind TEXT NOT NULL, -- facility, search_chunk, city, place, alias, ...
  key TEXT NOT NULL,
  json TEXT NOT NULL,
  hash TEXT NOT NULL,
  published_hash TEXT,
  PRIMARY KEY (kind, key)
);

-- Matches the jobs are not sure about, for the owner to decide.
CREATE TABLE admin_queue (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL, -- crosswalk, succession, geocode, google_place, ...
  key TEXT NOT NULL,
  payload TEXT NOT NULL, -- JSON
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved', 'rejected')),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE (kind, key)
);
