-- Google place IDs. From Google we keep only the place_id (in facility_ids, or in admin_queue while
-- unsure): its terms don't let us keep names, addresses, coordinates or ratings.

-- HTTP requests sent (retries included) per California day, the day Google's own quotas use.
CREATE TABLE google_requests (
  day TEXT PRIMARY KEY,
  requests INTEGER NOT NULL
);

-- The last answer for each facility. Asked again after a year, or when our own details change.
CREATE TABLE google_attempts (
  facility_id TEXT PRIMARY KEY REFERENCES facilities (id),
  asked TEXT NOT NULL, -- JSON [query, lat, lng], all our own data
  result TEXT NOT NULL CHECK (result IN ('matched', 'queued', 'none', 'skipped')),
  match_method TEXT, -- 'text_ids+distance' when matched
  tried_on TEXT NOT NULL
);

-- Days a facility's lookup failed, until it works or is skipped.
CREATE TABLE google_failures (
  facility_id TEXT NOT NULL REFERENCES facilities (id),
  day TEXT NOT NULL,
  PRIMARY KEY (facility_id, day)
);
