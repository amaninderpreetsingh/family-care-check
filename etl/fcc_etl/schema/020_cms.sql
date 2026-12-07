-- Medicare nursing-home data, loaded by cms_loader.py. Releases are named by the date CMS posted them.

-- What each release held. CMS leaves some datasets out of some releases.
CREATE TABLE cms_loads (
  dataset TEXT NOT NULL, -- CMS's id: r5ix-sfxw, ...
  released_on TEXT NOT NULL,
  release_id INTEGER NOT NULL REFERENCES source_releases (id),
  rows INTEGER NOT NULL,
  PRIMARY KEY (dataset, released_on)
);

-- History. Rows are never deleted. removed_from_source_at is the date of the first release without
-- the row, NULL while the latest one still has it. Other columns hold what the last release with
-- the row said.

-- Read a removed citation with care. If the latest release still has that ccn and survey_date (here
-- or in svdt-c123, the inspection dates), the finding was withdrawn or its severity changed: don't
-- show it as a finding. That was 3% of removals in December 2026. Otherwise the survey got too old
-- for CMS's file.
CREATE TABLE cms_citations (
  ccn TEXT NOT NULL,
  survey_date TEXT NOT NULL,
  tag TEXT NOT NULL, -- F0689. K and E tags are fire safety.
  scope_severity TEXT NOT NULL, -- A to L. G and up: actual harm or worse.
  survey_type TEXT NOT NULL, -- Health, Fire Safety
  category TEXT,
  description TEXT,
  correction_status TEXT,
  corrected_on TEXT,
  cycle INTEGER,
  standard TEXT, -- Y or N, like the next four
  complaint TEXT,
  infection_control TEXT,
  idr TEXT, -- the home is disputing it
  iidr TEXT,
  survey_footnote TEXT,
  first_seen_release_id INTEGER NOT NULL REFERENCES source_releases (id),
  first_seen_on TEXT NOT NULL,
  last_seen_release_id INTEGER NOT NULL REFERENCES source_releases (id),
  last_seen_on TEXT NOT NULL,
  removed_from_source_at TEXT,
  PRIMARY KEY (ccn, survey_date, tag, scope_severity, survey_type)
) WITHOUT ROWID;

-- A changed amount is a new row, and the old one is marked removed.
CREATE TABLE cms_penalties (
  ccn TEXT NOT NULL,
  penalty_key TEXT NOT NULL, -- every value below but fine_id, plus a counter for identical rows
  penalty_date TEXT NOT NULL, -- the inspection that led to it
  penalty_type TEXT NOT NULL, -- Fine, Payment Denial
  fine_amount INTEGER,
  denial_start TEXT,
  denial_days INTEGER,
  fine_id TEXT, -- since June 2026
  first_seen_release_id INTEGER NOT NULL REFERENCES source_releases (id),
  first_seen_on TEXT NOT NULL,
  last_seen_release_id INTEGER NOT NULL REFERENCES source_releases (id),
  last_seen_on TEXT NOT NULL,
  removed_from_source_at TEXT,
  PRIMARY KEY (ccn, penalty_key)
) WITHOUT ROWID;

-- One row per home, as of the last release that listed it. CMS lists only active homes.
-- A *_fn column is a footnote code that explains the value or why there is none: cms_loader.FOOTNOTES.
CREATE TABLE cms_providers (
  ccn TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT,
  city TEXT,
  state TEXT NOT NULL,
  zip TEXT,
  county TEXT,
  phone TEXT,
  beds INTEGER,
  provider_type TEXT, -- Medicare, Medicaid, Medicare and Medicaid
  lat REAL,
  lng REAL,
  geocode_fn TEXT, -- 22: the point is the ZIP code's, not the building's
  overall INTEGER,
  overall_fn TEXT,
  inspection INTEGER,
  inspection_fn TEXT,
  staffing INTEGER,
  staffing_fn TEXT,
  qm INTEGER,
  qm_fn TEXT,
  turnover REAL,
  turnover_fn TEXT,
  rn_turnover REAL,
  rn_turnover_fn TEXT,
  data TEXT NOT NULL, -- JSON: every column of the file that isn't blank, under CMS's names
  first_seen_release_id INTEGER NOT NULL REFERENCES source_releases (id),
  first_seen_on TEXT NOT NULL,
  last_seen_release_id INTEGER NOT NULL REFERENCES source_releases (id),
  last_seen_on TEXT NOT NULL,
  removed_from_source_at TEXT
);
CREATE INDEX cms_providers_state ON cms_providers (state);

-- The other 14 datasets, newest version only: quality measures, owners, averages, tag texts, ...
CREATE TABLE cms_rows (
  dataset TEXT NOT NULL,
  ccn TEXT, -- NULL in national and state tables
  release_id INTEGER NOT NULL REFERENCES source_releases (id),
  data TEXT NOT NULL -- JSON under CMS's names, without blanks or the home's name and address
);
CREATE INDEX cms_rows_ccn ON cms_rows (dataset, ccn);
