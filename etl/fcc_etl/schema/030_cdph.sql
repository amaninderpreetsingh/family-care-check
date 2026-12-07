-- CDPH state enforcement actions: every licensed facility type, about the last 5 years.
-- A change to any field (appeal, disposition, balance, ...) adds a row. Read the current ones with
-- WHERE replaced_on IS NULL; a penalty's history is its rows in id order.
CREATE TABLE cdph_penalties (
  id INTEGER PRIMARY KEY,
  penalty_number TEXT NOT NULL, -- text, like cdph_facid: both can start with 0
  cdph_facid TEXT NOT NULL,
  facility_name TEXT NOT NULL,
  facility_name_when_issued TEXT,
  facility_type TEXT NOT NULL, -- 'Skilled Nursing Facility', ...
  county TEXT,
  district_office TEXT,
  penalty_type TEXT NOT NULL, -- 'Citation - B', 'AP - 3.2 NHPPD', ...
  penalty_type_code TEXT,
  category TEXT,
  class_initial TEXT,
  class_final TEXT,
  citation_date TEXT,
  issue_date TEXT NOT NULL,
  violation_from TEXT,
  violation_to TEXT,
  appeal_received_date TEXT,
  disposition TEXT, -- 'Open' or 'Closed'
  amount_initial INTEGER, -- whole dollars, like the next two
  amount_final INTEGER,
  balance INTEGER, -- can be below 0
  intake_ids TEXT, -- as published, or 'No complaints found'
  violations TEXT, -- as published, or 'No violations found'
  survey_id TEXT,
  -- The report: .../CalHealthFind/Pages/{url_pt1}.aspx?{url_pt2}={url_pt3}
  url_pt1 TEXT,
  url_pt2 TEXT,
  url_pt3 TEXT,
  row_hash TEXT NOT NULL,
  first_seen_on TEXT NOT NULL,
  first_seen_release_id INTEGER NOT NULL REFERENCES source_releases (id),
  last_seen_release_id INTEGER NOT NULL REFERENCES source_releases (id),
  replaced_on TEXT, -- the day we saw a newer version of this penalty
  removed_from_source_at TEXT -- the day it was gone from the file, usually because it got too old
);
CREATE UNIQUE INDEX cdph_penalties_current ON cdph_penalties (penalty_number) WHERE replaced_on IS NULL;
CREATE INDEX cdph_penalties_number ON cdph_penalties (penalty_number);
CREATE INDEX cdph_penalties_facid ON cdph_penalties (cdph_facid);
