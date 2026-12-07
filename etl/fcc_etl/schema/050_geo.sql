-- Where places are, from the US Census Bureau (public domain).

-- The last address we asked the Census geocoder about for each place. Asked again only if it changes.
CREATE TABLE geocode_attempts (
  place_id INTEGER PRIMARY KEY REFERENCES places (id),
  address TEXT NOT NULL, -- JSON [street, city, state, zip], as sent
  result TEXT NOT NULL CHECK (result IN ('matched', 'unmatched')),
  tried_at TEXT NOT NULL
);

-- The middle of each ZIP code area: for "near 94404" searches, never as a home's own location.
CREATE TABLE zcta (
  zip TEXT PRIMARY KEY,
  lat REAL NOT NULL,
  lng REAL NOT NULL
) WITHOUT ROWID;
