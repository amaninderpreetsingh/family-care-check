-- The report pages on Cal Health Find that cdph_penalties links to. Several penalties can share one.
-- Their text is in source_documents (kind 'chf_1424' or 'chf_2567', source_key = report).
CREATE TABLE chf_pages (
  page TEXT NOT NULL, -- cdph_penalties.url_pt1
  report TEXT NOT NULL, -- cdph_penalties.url_pt3
  -- 'failed': tried again on the next run. 'unreadable': we got a PDF (it stays in RAW about 30 days)
  -- but can't read it. After a fix to the reader, set those to 'failed'.
  status TEXT NOT NULL CHECK (status IN ('read', 'no PDF online', 'unreadable', 'failed')),
  problem TEXT, -- why it's unreadable or failed
  -- Its newest text. Stays if a later look failed or found no PDF, so check status too.
  document_id INTEGER REFERENCES source_documents (id),
  penalty_row INTEGER NOT NULL, -- the newest cdph_penalties.id when we looked. A newer one: look again.
  checked_at TEXT NOT NULL,
  PRIMARY KEY (page, report)
);
