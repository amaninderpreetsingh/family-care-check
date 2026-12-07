-- Nursing homes in the state's list of licensed health facilities (CDPH). It ties three agencies' ids
-- together. Holds only the latest list, which has only open homes.
CREATE TABLE cdph_listing (
  facid TEXT PRIMARY KEY, -- facility_ids.cdph_facid. Text, like the next two: they can start with 0.
  ccn TEXT, -- a hospital's nursing unit can have the hospital's number, which is not in cms_providers
  hcai_id TEXT, -- facility_ids.hcai_oshpd
  name TEXT NOT NULL,
  street TEXT,
  city TEXT,
  zip TEXT,
  county TEXT,
  capacity INTEGER,
  release_id INTEGER NOT NULL REFERENCES source_releases (id)
);

-- Licensed by the state but not on Medicare's list, so they get no page yet (29 in November 2026).
CREATE VIEW cdph_homes_without_page AS
SELECT * FROM cdph_listing
WHERE facid NOT IN (SELECT id_value FROM facility_ids WHERE id_type = 'cdph_facid');
