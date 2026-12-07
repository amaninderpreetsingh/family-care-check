-- Medicare's past releases, replayed by cms_archive.py into the tables of 020_cms.sql.

-- The ZIPs that are done. Delete a row to load that ZIP again.
CREATE TABLE cms_archive_zips (
  released_on TEXT PRIMARY KEY,
  release_id INTEGER NOT NULL REFERENCES source_releases (id),
  loaded_at TEXT NOT NULL
);

-- Every finding, and whether it still stands. Use this, not the rule in 020_cms.sql: that one looks only at
-- the latest release, so a finding withdrawn in 2020 would count again once its survey left the file.
--   current    in Medicare's latest file
--   aged_out   too old for the file: still a finding, "no longer in the current CMS file"
--   withdrawn  Medicare removed it or changed its severity. Don't show it.
-- A finding is withdrawn if it left the file
--   * before others from its survey. Surveys of different kinds can share a day and leave at different
--     times, so the standard flag must match, and outside standard surveys the complaint flag too.
--   * replaced by the same tag from that day, whatever the flags.
--   * too early: findings from outside a standard survey stay 3 years. In the 92 releases to December 2026,
--     about 1,500 left within 30 months while the home was still listed.
-- Standard surveys leave after 3 newer ones, at no fixed age. If all findings of one are withdrawn, the files
-- can't tell, and it says aged_out.
CREATE VIEW cms_findings AS
SELECT
  c.*,
  CASE
    WHEN c.removed_from_source_at IS NULL THEN 'current'
    WHEN EXISTS (
      SELECT 1 FROM cms_citations AS other
      WHERE other.ccn = c.ccn AND other.survey_date = c.survey_date AND other.survey_type = c.survey_type
        AND other.last_seen_on > c.last_seen_on
        AND (
          (other.standard IS c.standard AND (c.standard = 'Y' OR other.complaint IS c.complaint))
          OR (other.tag = c.tag AND other.first_seen_on > c.last_seen_on)
        )
    ) THEN 'withdrawn'
    WHEN c.survey_type = 'Health' AND c.standard = 'N'
      AND c.removed_from_source_at < date(c.survey_date, '+30 months') -- well short of 3 years, to be sure
      AND EXISTS (SELECT 1 FROM cms_providers AS p WHERE p.ccn = c.ccn AND p.last_seen_on >= c.removed_from_source_at)
    THEN 'withdrawn'
    ELSE 'aged_out'
  END AS standing
FROM cms_citations AS c;

-- For the owner to check: withdrawn only because standard findings with the other complaint flag stayed. A few
-- may be valid, from two surveys on one day.
CREATE VIEW cms_audit AS
SELECT * FROM cms_findings AS f
WHERE f.standing = 'withdrawn' AND f.standard = 'Y' AND NOT EXISTS (
  SELECT 1 FROM cms_citations AS other
  WHERE other.ccn = f.ccn AND other.survey_date = f.survey_date AND other.survey_type = f.survey_type
    AND other.last_seen_on > f.last_seen_on
    AND (
      (other.standard = 'Y' AND other.complaint IS f.complaint)
      OR (other.tag = f.tag AND other.first_seen_on > f.last_seen_on)
    )
);

-- "Inspections since ...", for each home and survey type (Health, Fire Safety). Surveys without findings
-- aren't in cms_citations, so a home with none has no row: see svdt-c123 in cms_rows.
CREATE VIEW cms_coverage AS
SELECT ccn, survey_type, min(survey_date) AS since, max(survey_date) AS latest
FROM cms_citations
GROUP BY ccn, survey_type;
