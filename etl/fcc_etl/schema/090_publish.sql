-- How many items publish sent to the live site on each UTC day, for its daily cap.
CREATE TABLE publish_days (
  day TEXT PRIMARY KEY, -- 2026-12-08
  items INTEGER NOT NULL
);
