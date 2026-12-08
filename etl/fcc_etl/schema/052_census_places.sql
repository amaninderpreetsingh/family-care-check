-- The middle of each city, town and census-designated place in California, from the US Census Bureau
-- (public domain): for "near Foster City" searches. The `places` table is something else: the homes.
CREATE TABLE census_places (
  id TEXT PRIMARY KEY, -- the Census GEOID: '0625338'
  name TEXT NOT NULL UNIQUE, -- 'Foster City', without 'city', 'town' or 'CDP'
  lat REAL NOT NULL,
  lng REAL NOT NULL
) WITHOUT ROWID;

-- From another Census file, so a place can be missing here.
CREATE TABLE census_place_county (
  id TEXT PRIMARY KEY, -- as in census_places
  county TEXT NOT NULL -- 'San Mateo', without 'County'
) WITHOUT ROWID;
