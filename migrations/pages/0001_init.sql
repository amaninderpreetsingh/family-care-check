-- PAGES: published public data. Written only by the ETL, with upserts (never INSERT OR REPLACE).
-- Shapes: contracts/pages.schema.json. "hash" is the ETL's change check.
-- Every index costs a written row per upsert (Free plan: 100k a day), so there are few.

CREATE TABLE facility_pages (
  id INTEGER PRIMARY KEY, -- rowid of facility_names_fts
  slug TEXT NOT NULL UNIQUE,
  facility_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('snf', 'rcfe')),
  scope TEXT NOT NULL CHECK (scope IN ('ca_full', 'us_cms')),
  state TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'pending', 'probation')),
  robots TEXT NOT NULL CHECK (robots IN ('index', 'noindex')),
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  data_changed_at TEXT NOT NULL,
  hash TEXT NOT NULL,
  card TEXT NOT NULL, -- FacilityPage.card (SearchIndexEntry), plain JSON
  model BLOB NOT NULL -- FacilityPage, gzipped JSON. Last, so other reads skip it.
);

-- Old slugs. The site redirects alias to slug.
CREATE TABLE facility_aliases (
  alias TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  hash TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE search_chunks (
  key TEXT PRIMARY KEY, -- ca-san-mateo
  hash TEXT NOT NULL,
  json BLOB NOT NULL -- SearchChunk, gzipped JSON
);

CREATE TABLE city_pages (
  key TEXT PRIMARY KEY, -- ca/foster-city
  state TEXT NOT NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  county TEXT NOT NULL,
  facility_count INTEGER NOT NULL,
  robots TEXT NOT NULL CHECK (robots IN ('index', 'noindex')),
  data_changed_at TEXT NOT NULL,
  hash TEXT NOT NULL,
  model BLOB NOT NULL -- CityPage, gzipped JSON
);

-- PlaceLookup, one column per property.
CREATE TABLE places_lookup (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('city', 'zip')),
  norm TEXT NOT NULL,
  label TEXT NOT NULL,
  city TEXT NOT NULL,
  city_slug TEXT,
  state TEXT NOT NULL,
  county TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  chunk_key TEXT NOT NULL,
  facility_count INTEGER NOT NULL,
  hash TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX places_lookup_norm ON places_lookup (norm);

-- Name search. The triggers below keep it in step with facility_pages; never write to it directly.
-- Apostrophes are dropped (the same four as normalizeText in src/lib/db/pages.ts), so "Janie's", "Janie’s" and "Janies" all match.
CREATE VIRTUAL TABLE facility_names_fts USING fts5(
  name, city,
  content = '', contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER facility_names_insert AFTER INSERT ON facility_pages BEGIN
  DELETE FROM facility_names_fts WHERE rowid = new.id;
  INSERT INTO facility_names_fts (rowid, name, city)
  VALUES (new.id,
    replace(replace(replace(replace(new.name, '''', ''), '’', ''), '‘', ''), '`', ''),
    replace(replace(replace(replace(new.city, '''', ''), '’', ''), '‘', ''), '`', ''));
END;

CREATE TRIGGER facility_names_update AFTER UPDATE OF name, city ON facility_pages
WHEN new.name <> old.name OR new.city <> old.city BEGIN
  DELETE FROM facility_names_fts WHERE rowid = new.id;
  INSERT INTO facility_names_fts (rowid, name, city)
  VALUES (new.id,
    replace(replace(replace(replace(new.name, '''', ''), '’', ''), '‘', ''), '`', ''),
    replace(replace(replace(replace(new.city, '''', ''), '’', ''), '‘', ''), '`', ''));
END;

CREATE TRIGGER facility_names_delete AFTER DELETE ON facility_pages BEGIN
  DELETE FROM facility_names_fts WHERE rowid = old.id;
END;

-- SourceFreshness, one column per property.
CREATE TABLE source_freshness (
  source TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  expected_days INTEGER NOT NULL,
  as_of TEXT,
  last_success_at TEXT,
  last_checked_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'late', 'failed')),
  note TEXT
) WITHOUT ROWID;

CREATE TABLE spot_check_items (
  id TEXT PRIMARY KEY,
  sample_date TEXT NOT NULL,
  json TEXT NOT NULL -- SpotCheckItem, plain JSON
);
CREATE INDEX spot_check_items_date ON spot_check_items (sample_date);

-- generated_at, data_version
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;
