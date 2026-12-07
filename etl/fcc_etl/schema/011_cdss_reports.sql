-- The inspection and complaint reports the state publishes for each assisted living license.
-- Their text is in source_documents (kind 'cdss_report').

-- One row per license we tried to read. One that never had a visit has no reports and no row.
-- The state's own counts often cover more visits than it publishes reports for, so both are kept, as they
-- were at the same moment.
CREATE TABLE cdss_report_lists (
  license TEXT PRIMARY KEY REFERENCES cdss_rcfe (license),
  seen TEXT, -- JSON: the visit dates and citation counts when we last read the whole list
  published_reports INTEGER, -- NULL: never read in full, so unknown, not 0
  type_a INTEGER,
  type_b INTEGER,
  read_at TEXT,
  failed_at TEXT -- set while the last try failed
);

-- One row per report ever listed.
CREATE TABLE cdss_reports (
  report_key TEXT PRIMARY KEY, -- the state's title for it, also source_documents.source_key
  license TEXT NOT NULL REFERENCES cdss_rcfe (license),
  document_id INTEGER NOT NULL REFERENCES source_documents (id), -- its current text
  -- Once set, don't link to the document's source_url: the state numbers reports by their place in the
  -- list, so that address may now show another report. Not set when the whole license leaves the state's
  -- file: check cdss_rcfe.removed_from_source_at too.
  removed_from_source_at TEXT
);
CREATE INDEX cdss_reports_license ON cdss_reports (license);
