-- Every county that each ZIP code area touches, from the US Census Bureau (public domain).
CREATE TABLE zcta_county (
  zip TEXT NOT NULL,
  county TEXT NOT NULL, -- 'Sacramento', without 'County'
  land INTEGER NOT NULL, -- square meters of the area in this county
  PRIMARY KEY (zip, county)
) WITHOUT ROWID;
