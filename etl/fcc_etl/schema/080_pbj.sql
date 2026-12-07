-- CMS payroll staffing (PBJ) for California nursing homes, one row per home and quarter.
-- Hours are per resident per day, not rounded. They match the "reported" hours in CMS Provider Info.
-- CMS leaves those blank for a home whose data it couldn't validate (footnote 25). This table still
-- has that home, so check Provider Info before showing its numbers.
CREATE TABLE pbj_quarters (
  ccn TEXT NOT NULL, -- text: CCNs can start with 0 or hold letters
  quarter_start TEXT NOT NULL, -- 2026-04-01 for April to June 2026
  days INTEGER NOT NULL, -- days with residents. Only these count below.
  residents REAL NOT NULL, -- average per day
  rn REAL NOT NULL, -- with the director of nursing and RNs doing admin work
  lpn REAL NOT NULL, -- with LPNs doing admin work
  aide REAL NOT NULL, -- with aides in training and medication aides
  total REAL NOT NULL, -- rn + lpn + aide
  weekend_rn REAL, -- NULL: no residents on any weekend
  weekend_total REAL,
  contract_share REAL, -- 0 to 1: contract staff's part of hands-on RN, LPN and CNA hours
  release_id INTEGER NOT NULL REFERENCES source_releases (id),
  PRIMARY KEY (ccn, quarter_start)
);

-- The download in progress: raw API pages, so a stopped run goes on where it was. Emptied after the load.
CREATE TABLE pbj_pages (
  dataset_id TEXT NOT NULL,
  modified TEXT NOT NULL, -- CMS's date for the dataset
  "offset" INTEGER NOT NULL,
  content BLOB NOT NULL,
  PRIMARY KEY (dataset_id, modified, "offset")
);
