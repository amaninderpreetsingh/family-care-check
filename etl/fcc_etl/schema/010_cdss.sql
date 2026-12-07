-- Assisted living (RCFE) licenses from the state's CDSS file and its FacilityDetail pages.

-- One row per license ever seen in the file, closed ones and applications included.
-- The state drops a license about 5 years after it closes. We keep it.
CREATE TABLE cdss_rcfe (
  license TEXT PRIMARY KEY,
  data TEXT NOT NULL, -- JSON: the file's own columns, plus "complaints" (null if the state's list is broken)
  first_seen_release_id INTEGER NOT NULL REFERENCES source_releases (id),
  last_seen_release_id INTEGER NOT NULL REFERENCES source_releases (id),
  removed_from_source_at TEXT,
  detail TEXT, -- JSON: the last good FacilityDetail response
  detail_release_id INTEGER REFERENCES source_releases (id),
  detail_checked_at TEXT,
  detail_due INTEGER NOT NULL DEFAULT 1 -- 1: changed since we last read its detail. 2: reading it failed.
);

-- Every version of a row, oldest first. The newest is the one in cdss_rcfe.
CREATE TABLE cdss_rcfe_history (
  id INTEGER PRIMARY KEY,
  license TEXT NOT NULL REFERENCES cdss_rcfe (license),
  release_id INTEGER NOT NULL REFERENCES source_releases (id),
  seen_at TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX cdss_rcfe_history_license ON cdss_rcfe_history (license);
